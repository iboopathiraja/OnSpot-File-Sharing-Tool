package com.beyondzero.onspot.data.settings

import android.content.Context
import android.os.Build

class SettingsManager(context: Context) {
    private val prefs = context.getSharedPreferences("onspot_settings", Context.MODE_PRIVATE)

    var deviceName: String
        get() = prefs.getString("device_name", Build.MODEL) ?: Build.MODEL
        set(value) {
            prefs.edit().putString("device_name", value).apply()
        }

    var hasCompletedOnboarding: Boolean
        get() = prefs.getBoolean("has_completed_onboarding", false)
        set(value) {
            prefs.edit().putBoolean("has_completed_onboarding", value).apply()
        }

    var avatarIndex: Int
        get() = prefs.getInt("avatar_index", 1)
        set(value) {
            prefs.edit().putInt("avatar_index", value).apply()
        }

    /** Id of this phone's own profile photo (ProfilePhotos), or null for the preset picture. */
    var customAvatar: String?
        get() = prefs.getString("custom_avatar", null)
        set(value) {
            prefs.edit().putString("custom_avatar", value).apply()
        }

    /** Profile photos other paired devices sent us: certificate fingerprint -> photo id. */
    var peerPhotos: Map<String, String>
        get() = try {
            val o = org.json.JSONObject(prefs.getString("peer_photos", "{}") ?: "{}")
            o.keys().asSequence().associateWith { o.optString(it) }
        } catch (_: Exception) { emptyMap() }
        set(value) {
            val o = org.json.JSONObject()
            value.forEach { (fp, id) -> o.put(fp, id) }
            prefs.edit().putString("peer_photos", o.toString()).apply()
        }

    /** "wifi": find every device on the connected Wi-Fi. "hotspot": direct hotspot link (mDNS only). */
    var connectionMode: String
        get() = prefs.getString("connection_mode", MODE_WIFI) ?: MODE_WIFI
        set(value) {
            prefs.edit().putString("connection_mode", if (value == MODE_HOTSPOT) MODE_HOTSPOT else MODE_WIFI).apply()
        }

    /**
     * Devices the user paired with (both screens showed the same code), by certificate
     * fingerprint -> device name. Only these may send files, messages or clipboard.
     */
    var pairedDevices: Map<String, String>
        get() = try {
            val o = org.json.JSONObject(prefs.getString("paired_devices", "{}") ?: "{}")
            o.keys().asSequence().associateWith { o.optString(it) }
        } catch (_: Exception) { emptyMap() }
        set(value) {
            val o = org.json.JSONObject()
            value.forEach { (fp, name) -> o.put(fp, name) }
            prefs.edit().putString("paired_devices", o.toString()).apply()
        }

    companion object {
        const val MODE_WIFI = "wifi"
        const val MODE_HOTSPOT = "hotspot"
    }
}
