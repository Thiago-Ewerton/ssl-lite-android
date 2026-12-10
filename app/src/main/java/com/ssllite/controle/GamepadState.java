package com.ssllite.controle;

import android.os.Build;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.view.InputDevice;
import android.view.KeyEvent;
import android.view.MotionEvent;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Lê o controle (GameSir ou qualquer outro) pelos eventos do Android e entrega
 * para a tela no formato do "standard mapping" da Gamepad API do navegador:
 *   botões: 0 A, 1 B, 2 X, 3 Y, 4 LB, 5 RB, 6 LT, 7 RT, 8 Select, 9 Start,
 *           10 L3, 11 R3, 12 ↑, 13 ↓, 14 ←, 15 →, 16 Home
 *   eixos:  0 esq. X, 1 esq. Y, 2 dir. X, 3 dir. Y  (pra baixo/direita = +)
 * Assim o mesmo lite.js serve no navegador e no app.
 */
final class GamepadState {
    private final boolean[] buttons = new boolean[17];
    private final float[] axes = new float[4];
    // direcional pode chegar como teclas ou como eixo HAT; guarda os dois
    private final boolean[] dpadKeys = new boolean[4];
    private final boolean[] dpadHat = new boolean[4];
    private boolean triggerKeyL, triggerKeyR, triggerAxisL, triggerAxisR;
    private int deviceId = -1;
    private String name = "";

    static boolean isGamepad(InputDevice d) {
        if (d == null || d.isVirtual()) return false;
        int s = d.getSources();
        return (s & InputDevice.SOURCE_GAMEPAD) == InputDevice.SOURCE_GAMEPAD
                || (s & InputDevice.SOURCE_JOYSTICK) == InputDevice.SOURCE_JOYSTICK;
    }

    private static int buttonIndex(int keyCode) {
        switch (keyCode) {
            case KeyEvent.KEYCODE_BUTTON_A: return 0;
            case KeyEvent.KEYCODE_BUTTON_B: return 1;
            case KeyEvent.KEYCODE_BUTTON_X: return 2;
            case KeyEvent.KEYCODE_BUTTON_Y: return 3;
            case KeyEvent.KEYCODE_BUTTON_L1: return 4;
            case KeyEvent.KEYCODE_BUTTON_R1: return 5;
            case KeyEvent.KEYCODE_BUTTON_L2: return 6;
            case KeyEvent.KEYCODE_BUTTON_R2: return 7;
            case KeyEvent.KEYCODE_BUTTON_SELECT: return 8;
            case KeyEvent.KEYCODE_BUTTON_START: return 9;
            case KeyEvent.KEYCODE_BUTTON_THUMBL: return 10;
            case KeyEvent.KEYCODE_BUTTON_THUMBR: return 11;
            case KeyEvent.KEYCODE_DPAD_UP: return 12;
            case KeyEvent.KEYCODE_DPAD_DOWN: return 13;
            case KeyEvent.KEYCODE_DPAD_LEFT: return 14;
            case KeyEvent.KEYCODE_DPAD_RIGHT: return 15;
            case KeyEvent.KEYCODE_BUTTON_MODE: return 16;
            default: return -1;
        }
    }

    /** true = evento do controle consumido (não vai para o WebView nem vira "voltar"). */
    synchronized boolean onKey(KeyEvent e) {
        InputDevice d = e.getDevice();
        if (!isGamepad(d)) return false;
        int i = buttonIndex(e.getKeyCode());
        if (i < 0) return KeyEvent.isGamepadButton(e.getKeyCode());
        if (e.getAction() != KeyEvent.ACTION_DOWN && e.getAction() != KeyEvent.ACTION_UP) return true;
        boolean down = e.getAction() == KeyEvent.ACTION_DOWN;
        noteDevice(d);
        if (i >= 12 && i <= 15) {
            dpadKeys[i - 12] = down;
            mergeDpad();
        } else if (i == 6) {
            triggerKeyL = down;
            buttons[6] = triggerKeyL || triggerAxisL;
        } else if (i == 7) {
            triggerKeyR = down;
            buttons[7] = triggerKeyR || triggerAxisR;
        } else {
            buttons[i] = down;
        }
        return true;
    }

    synchronized boolean onMotion(MotionEvent e) {
        InputDevice d = e.getDevice();
        if (!isGamepad(d) || e.getAction() != MotionEvent.ACTION_MOVE) return false;
        noteDevice(d);
        axes[0] = axis(e, d, MotionEvent.AXIS_X);
        axes[1] = axis(e, d, MotionEvent.AXIS_Y);
        axes[2] = axis(e, d, MotionEvent.AXIS_Z);
        axes[3] = axis(e, d, MotionEvent.AXIS_RZ);
        float hx = e.getAxisValue(MotionEvent.AXIS_HAT_X);
        float hy = e.getAxisValue(MotionEvent.AXIS_HAT_Y);
        dpadHat[0] = hy < -0.5f;
        dpadHat[1] = hy > 0.5f;
        dpadHat[2] = hx < -0.5f;
        dpadHat[3] = hx > 0.5f;
        mergeDpad();
        float lt = Math.max(e.getAxisValue(MotionEvent.AXIS_LTRIGGER), e.getAxisValue(MotionEvent.AXIS_BRAKE));
        float rt = Math.max(e.getAxisValue(MotionEvent.AXIS_RTRIGGER), e.getAxisValue(MotionEvent.AXIS_GAS));
        triggerAxisL = lt > 0.5f;
        triggerAxisR = rt > 0.5f;
        buttons[6] = triggerKeyL || triggerAxisL;
        buttons[7] = triggerKeyR || triggerAxisR;
        return true;
    }

    private static float axis(MotionEvent e, InputDevice d, int axis) {
        InputDevice.MotionRange r = d.getMotionRange(axis, e.getSource());
        if (r == null) return 0;
        float v = e.getAxisValue(axis);
        return Math.abs(v) > r.getFlat() ? v : 0;
    }

    private void mergeDpad() {
        for (int k = 0; k < 4; k++) buttons[12 + k] = dpadKeys[k] || dpadHat[k];
    }

    private void noteDevice(InputDevice d) {
        if (d.getId() != deviceId) {
            deviceId = d.getId();
            name = d.getName();
        }
    }

    /** O controle ainda está conectado? Se sumiu, zera tudo (o robô para). */
    private void checkConnected() {
        if (deviceId != -1 && InputDevice.getDevice(deviceId) != null) return;
        clear();
        for (int id : InputDevice.getDeviceIds()) {
            InputDevice d = InputDevice.getDevice(id);
            if (isGamepad(d)) {
                deviceId = id;
                name = d.getName();
                return;
            }
        }
        deviceId = -1;
        name = "";
    }

    synchronized void clear() {
        java.util.Arrays.fill(buttons, false);
        java.util.Arrays.fill(axes, 0);
        java.util.Arrays.fill(dpadKeys, false);
        java.util.Arrays.fill(dpadHat, false);
        triggerKeyL = triggerKeyR = triggerAxisL = triggerAxisR = false;
    }

    synchronized String json() {
        checkConnected();
        if (deviceId == -1) return "null";
        JSONObject o = new JSONObject();
        try {
            o.put("id", name);
            JSONArray a = new JSONArray();
            for (float v : axes) a.put((double) v);
            o.put("axes", a);
            JSONArray b = new JSONArray();
            for (boolean v : buttons) b.put(v);
            o.put("buttons", b);
        } catch (JSONException ignored) { }
        return o.toString();
    }

    synchronized void rumble(int ms) {
        InputDevice d = deviceId != -1 ? InputDevice.getDevice(deviceId) : null;
        if (d == null) return;
        try {
            Vibrator v = d.getVibrator();
            if (v == null || !v.hasVibrator()) return;
            if (Build.VERSION.SDK_INT >= 26) v.vibrate(VibrationEffect.createOneShot(ms, VibrationEffect.DEFAULT_AMPLITUDE));
            else v.vibrate(ms);
        } catch (RuntimeException ignored) { }
    }
}
