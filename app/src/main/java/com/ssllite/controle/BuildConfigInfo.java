package com.ssllite.controle;

import android.content.Context;
import android.content.pm.PackageManager;

/** Versão do app (vem do número da compilação no GitHub Actions). */
final class BuildConfigInfo {
    private BuildConfigInfo() {}

    static String version(Context ctx) {
        try {
            return ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0).versionName;
        } catch (PackageManager.NameNotFoundException e) {
            return "?";
        }
    }
}
