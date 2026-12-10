package com.ssllite.controle;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.wifi.WifiManager;
import android.os.SystemClock;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.net.DatagramPacket;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.MulticastSocket;
import java.net.NetworkInterface;
import java.net.SocketTimeoutException;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Conversa direto com os robôs pelo Wi-Fi, sem PC:
 *   comandos  -> 224.0.1.99:19901  WrapperMessage{CommandList}  (forwarder do Pi repassa ao robô)
 *   feedback <-  224.0.1.99:19903  Feedback cru, de todos os robôs
 *
 * Segurança (mesmas ideias do telemetry-ui):
 *   - o comando é repetido a 100 Hz só enquanto a tela o renova; sem renovação por
 *     STALE_MS ele é descartado e o robô recebe alguns pacotes de velocidade zero;
 *   - stop()/stopAll() mandam zeros na hora (soltar tudo, trocar de robô, app em segundo plano);
 *   - o forwarder do Pi ainda tem o próprio watchdog de 1 s.
 */
final class RobotLink {
    private static final String TAG = "RobotLink";
    private static final String GROUP = "224.0.1.99";
    private static final int CONTROL_PORT = 19901;
    private static final int FEEDBACK_PORT = 19903;
    private static final int SEND_PERIOD_MS = 10;   // 100 Hz, igual ao telemetry-ui
    private static final long STALE_MS = 500;       // sem renovação -> para
    private static final long ONLINE_MS = 2000;     // feedback mais novo que isso = online
    private static final int ZERO_PACKETS = 5;      // zeros mandados ao parar

    private static final class Command {
        int id;
        double vx, vy, w, kickStrength;
        boolean front, chip, charge, dribbler;
        long at;
    }

    private static final class RobotState {
        Proto.Feedback fb;
        long seenAt;
        String from;
    }

    private final Context ctx;
    private final ConnectivityManager cm;
    private final WifiManager.MulticastLock multicastLock;
    private final ConcurrentHashMap<Integer, RobotState> robots = new ConcurrentHashMap<>();
    private final Object lock = new Object();

    private Command cmd;            // comando em vigor (um robô por vez)
    private int zeroId = -1;        // robô que deve receber zeros
    private int zeroLeft = 0;

    private volatile boolean running;
    private volatile MulticastSocket sendSock;
    private volatile MulticastSocket recvSock;
    private volatile Network network;
    private volatile String ifaceName = null;
    private volatile String localIp = null;
    private volatile String lastError = null;
    private volatile long txPackets = 0, rxPackets = 0;
    private Thread sender, receiver;

    RobotLink(Context context) {
        ctx = context.getApplicationContext();
        cm = (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
        WifiManager wm = (WifiManager) ctx.getSystemService(Context.WIFI_SERVICE);
        multicastLock = wm.createMulticastLock("ssl-lite");
        multicastLock.setReferenceCounted(false);
    }

    // ------------------------------------------------------------ ciclo de vida

    void start() {
        if (running) return;
        running = true;
        try { multicastLock.acquire(); } catch (RuntimeException e) { Log.w(TAG, "multicast lock", e); }
        sender = new Thread(this::sendLoop, "robot-send");
        receiver = new Thread(this::receiveLoop, "robot-recv");
        sender.start();
        receiver.start();
    }

    /** App saiu da tela: para o robô e libera a rede. */
    void stop() {
        stopAll();
        // dá tempo de os zeros saírem antes de fechar
        long until = SystemClock.elapsedRealtime() + 150;
        while (SystemClock.elapsedRealtime() < until) {
            synchronized (lock) { if (zeroLeft == 0) break; }
            SystemClock.sleep(10);
        }
        running = false;
        if (sender != null) sender.interrupt();
        if (receiver != null) receiver.interrupt();
        closeSockets();
        try { multicastLock.release(); } catch (RuntimeException ignored) { }
    }

    // ---------------------------------------------------------------- comandos

    void setCommand(int id, double vx, double vy, double w, boolean charge, boolean dribbler,
                    boolean front, boolean chip, double kickStrength) {
        if (id < 0 || id > 63) return;
        Command c = new Command();
        c.id = id;
        c.vx = finite(vx); c.vy = finite(vy); c.w = finite(w);
        c.charge = charge; c.dribbler = dribbler; c.front = front; c.chip = chip;
        c.kickStrength = Math.max(0, Math.min(7, finite(kickStrength)));
        c.at = SystemClock.elapsedRealtime();
        synchronized (lock) {
            if (cmd != null && cmd.id != id) { zeroId = cmd.id; zeroLeft = ZERO_PACKETS; }
            cmd = c;
        }
    }

    void stopRobot(int id) {
        synchronized (lock) {
            if (cmd != null && cmd.id == id) cmd = null;
            zeroId = id;
            zeroLeft = ZERO_PACKETS;
        }
    }

    void stopAll() {
        synchronized (lock) {
            if (cmd != null) { zeroId = cmd.id; zeroLeft = ZERO_PACKETS; }
            cmd = null;
        }
    }

    private static double finite(double v) {
        return Double.isNaN(v) || Double.isInfinite(v) ? 0 : v;
    }

    private void sendLoop() {
        long lastCheck = 0;
        while (running) {
            long now = SystemClock.elapsedRealtime();
            if (now - lastCheck > 1000) {
                ensureOpen();
                lastCheck = now;
            }
            byte[] packet = null;
            synchronized (lock) {
                if (cmd != null && now - cmd.at > STALE_MS) { // tela parou de renovar
                    zeroId = cmd.id;
                    zeroLeft = ZERO_PACKETS;
                    cmd = null;
                }
                if (cmd != null) {
                    Command c = cmd;
                    packet = Proto.encodeCommand(c.id, c.vx, c.vy, c.w, c.front, c.chip, c.charge, c.kickStrength, c.dribbler);
                } else if (zeroLeft > 0) {
                    zeroLeft--;
                    packet = Proto.encodeCommand(zeroId, 0, 0, 0, false, false, false, 0, false);
                }
            }
            if (packet != null) send(packet);
            try {
                Thread.sleep(SEND_PERIOD_MS);
            } catch (InterruptedException e) {
                if (!running) return;
            }
        }
    }

    private void send(byte[] data) {
        MulticastSocket s = sendSock;
        if (s == null) return;
        try {
            s.send(new DatagramPacket(data, data.length, InetAddress.getByName(GROUP), CONTROL_PORT));
            txPackets++;
        } catch (IOException e) {
            lastError = "envio: " + e.getMessage();
        }
    }

    // ---------------------------------------------------------------- feedback

    private void receiveLoop() {
        byte[] buf = new byte[2048];
        while (running) {
            MulticastSocket s = recvSock;
            if (s == null) {
                SystemClock.sleep(200);
                continue;
            }
            try {
                DatagramPacket p = new DatagramPacket(buf, buf.length);
                s.receive(p);
                Proto.Feedback fb = Proto.decodeFeedback(p.getData(), p.getLength());
                if (fb == null || fb.id < 0 || fb.id > 63) continue;
                RobotState st = new RobotState();
                st.fb = fb;
                st.seenAt = SystemClock.elapsedRealtime();
                st.from = p.getAddress() != null ? p.getAddress().getHostAddress() : null;
                robots.put(fb.id, st);
                rxPackets++;
            } catch (SocketTimeoutException ignored) {
                // nada chegou: segue
            } catch (IOException e) {
                if (running && s == recvSock) {
                    lastError = "recepção: " + e.getMessage();
                    SystemClock.sleep(200);
                }
            }
        }
    }

    // -------------------------------------------------------------------- rede

    /** Acha a rede Wi-Fi e (re)abre os sockets nela quando mudar. */
    private void ensureOpen() {
        Network wifi = findWifi();
        if (wifi == null) {
            if (network != null || sendSock != null) closeSockets();
            network = null;
            ifaceName = null;
            localIp = null;
            lastError = "sem Wi-Fi";
            return;
        }
        if (wifi.equals(network) && sendSock != null && recvSock != null) return;
        closeSockets();
        try {
            LinkProperties lp = cm.getLinkProperties(wifi);
            String name = lp != null ? lp.getInterfaceName() : null;
            NetworkInterface nif = name != null ? NetworkInterface.getByName(name) : null;
            String ip = null;
            if (lp != null) {
                for (LinkAddress la : lp.getLinkAddresses()) {
                    if (la.getAddress() instanceof Inet4Address) ip = la.getAddress().getHostAddress();
                }
            }

            // envio: TTL 1 (só a rede local), pela interface do Wi-Fi
            MulticastSocket out = new MulticastSocket();
            out.setTimeToLive(1);
            if (nif != null) out.setNetworkInterface(nif);
            try { wifi.bindSocket(out); } catch (IOException | RuntimeException ignored) { }

            // recepção: porta 19903, entra no grupo na interface do Wi-Fi
            MulticastSocket in = new MulticastSocket(null);
            in.setReuseAddress(true);
            in.bind(new InetSocketAddress(FEEDBACK_PORT));
            in.setSoTimeout(500);
            try { wifi.bindSocket(in); } catch (IOException | RuntimeException ignored) { }
            in.joinGroup(new InetSocketAddress(InetAddress.getByName(GROUP), FEEDBACK_PORT), nif);

            sendSock = out;
            recvSock = in;
            network = wifi;
            ifaceName = name;
            localIp = ip;
            lastError = null;
        } catch (IOException | RuntimeException e) {
            lastError = "rede: " + e.getMessage();
            closeSockets();
        }
    }

    private Network findWifi() {
        try {
            for (Network n : cm.getAllNetworks()) {
                NetworkCapabilities caps = cm.getNetworkCapabilities(n);
                if (caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return n;
            }
        } catch (RuntimeException ignored) { }
        return null;
    }

    private void closeSockets() {
        MulticastSocket a = sendSock, b = recvSock;
        sendSock = null;
        recvSock = null;
        if (a != null) a.close();
        if (b != null) b.close();
        network = null;
    }

    // ------------------------------------------------------------------ estado

    /** JSON para a tela: rede + robôs com feedback recente. */
    String stateJson() {
        JSONObject o = new JSONObject();
        try {
            long now = SystemClock.elapsedRealtime();
            o.put("wifi", sendSock != null);
            o.put("iface", ifaceName == null ? JSONObject.NULL : ifaceName);
            o.put("ip", localIp == null ? JSONObject.NULL : localIp);
            o.put("tx", txPackets);
            o.put("rx", rxPackets);
            o.put("error", lastError == null ? JSONObject.NULL : lastError);
            synchronized (lock) { o.put("commanding", cmd != null ? cmd.id : -1); }
            JSONArray arr = new JSONArray();
            for (RobotState st : robots.values()) {
                Proto.Feedback f = st.fb;
                long age = now - st.seenAt;
                double iMax = 0;
                for (double c : f.current) iMax = Math.max(iMax, Math.abs(c));
                JSONObject r = new JSONObject();
                r.put("id", f.id);
                r.put("online", age < ONLINE_MS);
                r.put("ageMs", age);
                r.put("battery", safe(f.battery));
                r.put("kickLoad", safe(f.capacitor));
                r.put("irBall", f.hasBall);
                r.put("vx", safe(f.vx));
                r.put("vy", safe(f.vy));
                r.put("w", safe(f.w));
                r.put("iMax", Math.round(safe(iMax) * 10) / 10.0);
                r.put("count", f.count);
                r.put("from", st.from == null ? JSONObject.NULL : st.from);
                arr.put(r);
            }
            o.put("robots", arr);
        } catch (JSONException e) {
            Log.w(TAG, "state json", e);
        }
        return o.toString();
    }

    private static double safe(double v) {
        return Double.isNaN(v) || Double.isInfinite(v) ? 0 : v;
    }
}
