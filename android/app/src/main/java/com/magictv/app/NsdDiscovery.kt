package com.magictv.app

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import java.net.InetAddress

/**
 * mDNS discovery of the stationary TV from the roaming phone.
 *
 * TV registers `_magictv._tcp` on port 8765 (see LinkServerActivity in the
 * display flavor); the phone discovers it, resolves the host, and pushes
 * the endpoint into the page via the MagicTvNative bridge. Manual IP entry
 * in the page's pair bar remains the fallback when mDNS is unavailable
 * (AP isolation, some routers).
 */
class NsdDiscovery(private val context: Context) {
    private val nsdManager =
        context.getSystemService(Context.NSD_SERVICE) as? NsdManager
    private var registrationListener: NsdManager.RegistrationListener? = null
    private var discoveryListener: NsdManager.DiscoveryListener? = null

    /** Display side: advertise this device as a magicTV screen. */
    fun register(serviceName: String, port: Int) {
        val manager = nsdManager ?: return
        unregister()
        val listener = object : NsdManager.RegistrationListener {
            override fun onServiceRegistered(info: NsdServiceInfo) {
                Log.d(TAG, "registered ${info.serviceName} :${info.port}")
            }
            override fun onRegistrationFailed(info: NsdServiceInfo, code: Int) {
                Log.e(TAG, "registration failed code=$code")
            }
            override fun onServiceUnregistered(info: NsdServiceInfo) {
                Log.d(TAG, "unregistered ${info.serviceName}")
            }
            override fun onUnregistrationFailed(info: NsdServiceInfo, code: Int) {
                Log.e(TAG, "unregistration failed code=$code")
            }
        }
        registrationListener = listener
        val service = NsdServiceInfo().apply {
            this.serviceName = serviceName
            serviceType = SERVICE_TYPE
            this.port = port
        }
        try {
            manager.registerService(service, NsdManager.PROTOCOL_DNS_SD, listener)
        } catch (e: Exception) {
            Log.e(TAG, "registerService failed", e)
        }
    }

    /** Remote side: find a magicTV screen and report host/port. */
    fun discover(onFound: (host: String, port: Int) -> Unit) {
        val manager = nsdManager ?: return
        stopDiscovery()
        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(type: String) {
                Log.d(TAG, "discovery started $type")
            }
            override fun onDiscoveryStopped(type: String) {
                Log.d(TAG, "discovery stopped $type")
            }
            override fun onStartDiscoveryFailed(type: String, code: Int) {
                Log.e(TAG, "start discovery failed code=$code")
            }
            override fun onStopDiscoveryFailed(type: String, code: Int) {
                Log.e(TAG, "stop discovery failed code=$code")
            }
            override fun onServiceFound(service: NsdServiceInfo) {
                Log.d(TAG, "found ${service.serviceName}, resolving…")
                manager.resolveService(service, object : NsdManager.ResolveListener {
                    override fun onResolveFailed(info: NsdServiceInfo, code: Int) {
                        Log.e(TAG, "resolve failed code=$code for ${info.serviceName}")
                    }
                    override fun onServiceResolved(info: NsdServiceInfo) {
                        // getHostAddresses() needs API 34+ (Tiramisu ext.):
                        // fall back to the classic single host pre-34.
                        val addr: InetAddress? =
                            if (android.os.Build.VERSION.SDK_INT >= 34) {
                                info.hostAddresses.firstOrNull { it.isIpv4Or6Literal() } ?: info.host
                            } else {
                                @Suppress("DEPRECATION")
                                info.host
                            }
                        if (addr != null && info.port > 0) {
                            Log.d(TAG, "resolved ${info.serviceName} -> ${addr.hostAddress}:${info.port}")
                            onFound(addr.hostAddress ?: return, info.port)
                        }
                    }
                })
            }
            override fun onServiceLost(service: NsdServiceInfo) {
                Log.d(TAG, "lost ${service.serviceName}")
            }
        }
        discoveryListener = listener
        try {
            manager.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener)
        } catch (e: Exception) {
            Log.e(TAG, "discoverServices failed", e)
        }
    }

    fun stopDiscovery() {
        val listener = discoveryListener ?: return
        discoveryListener = null
        runCatching { nsdManager?.stopServiceDiscovery(listener) }
    }

    fun unregister() {
        val listener = registrationListener ?: return
        registrationListener = null
        runCatching { nsdManager?.unregisterService(listener) }
    }

    private fun InetAddress.isIpv4Or6Literal(): Boolean =
        hostAddress?.contains(':') == true || hostAddress?.contains('.') == true

    companion object {
        private const val TAG = "MagicTvNsd"
        const val SERVICE_TYPE = "_magictv._tcp."
        const val DEFAULT_NAME = "magicTV"
    }
}
