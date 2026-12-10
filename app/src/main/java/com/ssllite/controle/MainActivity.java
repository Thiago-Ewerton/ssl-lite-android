package com.ssllite.controle;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;

/**
 * Tela única: o WebView mostra a interface (assets/index.html, a mesma do
 * telemetry-lite) e esta Activity dá a ela o que o navegador não tem:
 * UDP direto para os robôs (RobotLink) e o controle USB (GamepadState),
 * pela ponte JavaScript `window.Robot`.
 */
public class MainActivity extends Activity {
    private WebView web;
    private RobotLink link;
    private final GamepadState pad = new GamepadState();

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Window win = getWindow();
        win.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (Build.VERSION.SDK_INT >= 28) {
            WindowManager.LayoutParams lp = win.getAttributes();
            lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            win.setAttributes(lp);
        }

        link = new RobotLink(this);

        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#0d1117"));
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);          // ajustes salvos (localStorage)
        s.setAllowFileAccess(true);            // file:///android_asset
        s.setMediaPlaybackRequiresUserGesture(true);
        web.addJavascriptInterface(new Bridge(), "Robot");
        web.loadUrl("file:///android_asset/index.html");
        setContentView(web);
    }

    @Override
    protected void onResume() {
        super.onResume();
        hideSystemBars();
        web.onResume();
        link.start();
    }

    @Override
    protected void onPause() {
        // celular bloqueado / outro app: o robô para antes de qualquer coisa
        pad.clear();
        link.stop();
        web.onPause();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        link.stop();
        web.destroy();
        super.onDestroy();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) hideSystemBars();
    }

    @SuppressWarnings("deprecation")
    private void hideSystemBars() {
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController c = getWindow().getInsetsController();
            if (c != null) {
                c.hide(WindowInsets.Type.systemBars());
                c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
        } else {
            getWindow().getDecorView().setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                            | View.SYSTEM_UI_FLAG_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN);
        }
    }

    // botões e analógicos do controle vão para o GamepadState, não para o WebView
    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (pad.onKey(event)) return true;
        return super.dispatchKeyEvent(event);
    }

    @Override
    public boolean dispatchGenericMotionEvent(MotionEvent event) {
        if (pad.onMotion(event)) return true;
        return super.dispatchGenericMotionEvent(event);
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        // "voltar" do celular: volta para a lista em vez de fechar o app
        web.evaluateJavascript("(window.onNativeBack ? window.onNativeBack() : false)", (r) -> {
            if (!"true".equals(r)) super.onBackPressed();
        });
    }

    /** Métodos chamados pelo lite.js (rodam numa thread da ponte, não na UI). */
    private final class Bridge {
        @JavascriptInterface
        public String state() {
            return link.stateJson();
        }

        @JavascriptInterface
        public void command(int id, double vx, double vy, double w, boolean charge, boolean dribbler,
                            boolean front, boolean chip, double kickStrength) {
            link.setCommand(id, vx, vy, w, charge, dribbler, front, chip, kickStrength);
        }

        @JavascriptInterface
        public void stop(int id) {
            link.stopRobot(id);
        }

        @JavascriptInterface
        public String gamepad() {
            return pad.json();
        }

        @JavascriptInterface
        public void rumble(int ms) {
            pad.rumble(ms);
        }

        @JavascriptInterface
        public String version() {
            return BuildConfigInfo.version(MainActivity.this);
        }
    }
}
