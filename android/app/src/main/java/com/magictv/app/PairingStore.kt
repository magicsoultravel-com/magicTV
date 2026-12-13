package com.magictv.app

import android.content.Context
import android.content.SharedPreferences
import java.security.SecureRandom

/**
 * Pairing state for the phone↔TV link.
 *
 * TV side: generates the current PIN and a long-lived token. The PIN is
 * shown on screen (see MainActivity overlay); a phone that presents it
 * receives the persistent token and never has to pair again until the TV
 * regenerates it. Deliberately LAN-only MVP security: anyone on the same
 * Wi-Fi who sees the PIN can pair — acceptable for a personal sideload,
 * documented in docs/ANDROID_REMOTE.md.
 */
class PairingStore(context: Context) {
    private val prefs: SharedPreferences =
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    /** Current 6-digit PIN (regenerated when stale or on demand). */
    fun currentPin(): String = prefs.getString(KEY_PIN, null) ?: regeneratePin()

    fun regeneratePin(): String {
        val pin = "%06d".format(random.nextInt(1_000_000))
        prefs.edit().putString(KEY_PIN, pin).putLong(KEY_PIN_AT, System.currentTimeMillis()).apply()
        Log.d("MagicTvPairing", "PIN regenerated")
        return pin
    }

    fun pinIsFresh(): Boolean {
        val at = prefs.getLong(KEY_PIN_AT, 0L)
        return at > 0 && System.currentTimeMillis() - at < PIN_TTL_MS
    }

    fun checkPin(candidate: String): Boolean =
        candidate.isNotBlank() && candidate == currentPin() && pinIsFresh()

    /** Long-lived token handed to paired phones. */
    fun token(): String = prefs.getString(KEY_TOKEN, null) ?: newToken()

    fun rotateToken(): String = newToken()

    fun isTokenValid(candidate: String?): Boolean =
        !candidate.isNullOrBlank() && candidate == token()

    fun forgetToken() {
        prefs.edit().remove(KEY_TOKEN).apply()
    }

    private fun newToken(): String {
        val bytes = ByteArray(32)
        random.nextBytes(bytes)
        val token = bytes.joinToString("") { "%02x".format(it) }
        prefs.edit().putString(KEY_TOKEN, token).apply()
        return token
    }

    companion object {
        private const val PREFS_NAME = "magictv_pairing"
        private const val KEY_PIN = "pin"
        private const val KEY_PIN_AT = "pin_at"
        private const val KEY_TOKEN = "token"
        private const val PIN_TTL_MS = 10 * 60 * 1000L
        private val random = SecureRandom()
    }
}
