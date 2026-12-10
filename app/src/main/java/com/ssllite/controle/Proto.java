package com.ssllite.controle;

import java.io.ByteArrayOutputStream;

/**
 * Protobuf feito à mão, só com o que o app usa (SSLMessage.proto do ssl-pi):
 *
 *   WrapperMessage { CommandList command = 1; }
 *   CommandList    { repeated Speed speed = 1; }
 *   Speed          { uint32 id = 1; double vx = 2; double vy = 3; double w = 4;
 *                    bool front = 5; bool chip = 6; bool charge = 7;
 *                    double kickStrength = 8; bool dribbler = 9; }
 *   Feedback       { uint32 id = 1; double vx/vy/w = 2..4; double capacitorCharge = 13;
 *                    double batteryCharge = 14; bool hasBall = 15;
 *                    double current_m1..m4 = 24..27; uint32 feedback_count = 28; ... }
 *
 * Evita a dependência do protobuf-java e o passo de gerar código.
 */
final class Proto {
    private Proto() {}

    private static final int VARINT = 0, FIXED64 = 1, LEN = 2, FIXED32 = 5;

    /** Um comando: WrapperMessage{ command: CommandList{ speed: [Speed] } }. */
    static byte[] encodeCommand(int id, double vx, double vy, double w,
                                boolean front, boolean chip, boolean charge,
                                double kickStrength, boolean dribbler) {
        ByteArrayOutputStream speed = new ByteArrayOutputStream(64);
        writeVarintField(speed, 1, id);
        writeDoubleField(speed, 2, vx);
        writeDoubleField(speed, 3, vy);
        writeDoubleField(speed, 4, w);
        writeVarintField(speed, 5, front ? 1 : 0);
        writeVarintField(speed, 6, chip ? 1 : 0);
        writeVarintField(speed, 7, charge ? 1 : 0);
        writeDoubleField(speed, 8, kickStrength);
        writeVarintField(speed, 9, dribbler ? 1 : 0);

        ByteArrayOutputStream list = new ByteArrayOutputStream(80);
        writeLenField(list, 1, speed.toByteArray());

        ByteArrayOutputStream wrapper = new ByteArrayOutputStream(96);
        writeLenField(wrapper, 1, list.toByteArray());
        return wrapper.toByteArray();
    }

    static final class Feedback {
        int id;
        double vx, vy, w;
        double capacitor, battery;
        boolean hasBall;
        final double[] current = new double[4];
        long count;
    }

    /** Decodifica um Feedback cru (como chega na porta 19903). null se estiver corrompido. */
    static Feedback decodeFeedback(byte[] b, int len) {
        Feedback f = new Feedback();
        int[] pos = {0};
        try {
            while (pos[0] < len) {
                long key = readVarint(b, pos, len);
                int field = (int) (key >>> 3);
                int type = (int) (key & 7);
                switch (type) {
                    case VARINT: {
                        long v = readVarint(b, pos, len);
                        if (field == 1) f.id = (int) v;
                        else if (field == 15) f.hasBall = v != 0;
                        else if (field == 28) f.count = v;
                        break;
                    }
                    case FIXED64: {
                        double d = readDouble(b, pos, len);
                        if (field == 2) f.vx = d;
                        else if (field == 3) f.vy = d;
                        else if (field == 4) f.w = d;
                        else if (field == 13) f.capacitor = d;
                        else if (field == 14) f.battery = d;
                        else if (field >= 24 && field <= 27) f.current[field - 24] = d;
                        break;
                    }
                    case LEN: {
                        long n = readVarint(b, pos, len);
                        if (n < 0 || pos[0] + n > len) return null;
                        pos[0] += (int) n;
                        break;
                    }
                    case FIXED32:
                        if (pos[0] + 4 > len) return null;
                        pos[0] += 4;
                        break;
                    default:
                        return null;
                }
            }
        } catch (IndexOutOfBoundsException e) {
            return null;
        }
        // alguns firmwares mandam 0..1, outros 0..100 (mesma regra do telemetry-ui)
        if (f.capacitor <= 1.5) f.capacitor *= 100;
        return f;
    }

    // ---------------------------------------------------------------- escrita

    private static void writeVarint(ByteArrayOutputStream out, long v) {
        while ((v & ~0x7FL) != 0) {
            out.write((int) ((v & 0x7F) | 0x80));
            v >>>= 7;
        }
        out.write((int) v);
    }

    private static void writeVarintField(ByteArrayOutputStream out, int field, long v) {
        writeVarint(out, ((long) field << 3) | VARINT);
        writeVarint(out, v);
    }

    private static void writeDoubleField(ByteArrayOutputStream out, int field, double d) {
        writeVarint(out, ((long) field << 3) | FIXED64);
        long bits = Double.doubleToLongBits(d);
        for (int i = 0; i < 8; i++) out.write((int) (bits >>> (8 * i)) & 0xFF);
    }

    private static void writeLenField(ByteArrayOutputStream out, int field, byte[] data) {
        writeVarint(out, ((long) field << 3) | LEN);
        writeVarint(out, data.length);
        out.write(data, 0, data.length);
    }

    // ---------------------------------------------------------------- leitura

    private static long readVarint(byte[] b, int[] pos, int len) {
        long result = 0;
        for (int shift = 0; shift < 64; shift += 7) {
            if (pos[0] >= len) throw new IndexOutOfBoundsException();
            int x = b[pos[0]++] & 0xFF;
            result |= (long) (x & 0x7F) << shift;
            if ((x & 0x80) == 0) return result;
        }
        throw new IndexOutOfBoundsException();
    }

    private static double readDouble(byte[] b, int[] pos, int len) {
        if (pos[0] + 8 > len) throw new IndexOutOfBoundsException();
        long bits = 0;
        for (int i = 0; i < 8; i++) bits |= (long) (b[pos[0] + i] & 0xFF) << (8 * i);
        pos[0] += 8;
        return Double.longBitsToDouble(bits);
    }
}
