package com.magictv.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * TV flavor only (declared in the display manifest): relaunch the display
 * on boot so the stationary TV comes back to magicTV after a power cut.
 * The remote flavor does not register this receiver.
 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED &&
            intent.action != "android.intent.action.QUICKBOOT_POWERON"
        ) return
        Log.d(TAG, "boot completed — launching display")
        val launch = Intent(context, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        runCatching { context.startActivity(launch) }
            .onFailure { Log.e(TAG, "boot launch failed", it) }
    }

    companion object {
        private const val TAG = "MagicTvBoot"
    }
}
