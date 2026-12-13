package com.magictv.app

/** Thin wrapper so the codebase has one log tag and grep-friendly prefix. */
object Log {
    fun d(tag: String, msg: String) = android.util.Log.d(tag, msg)
    fun e(tag: String, msg: String, t: Throwable? = null) = android.util.Log.e(tag, msg, t)
}
