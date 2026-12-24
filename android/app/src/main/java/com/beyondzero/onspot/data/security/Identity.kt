package com.beyondzero.onspot.data.security

import android.content.Context
import android.util.Base64
import android.util.Log
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.Socket
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.SecureRandom
import java.security.Signature
import java.security.cert.CertificateException
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec
import java.security.spec.PKCS8EncodedKeySpec
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.X509ExtendedTrustManager

/**
 * This phone's TLS identity (protocol version 2, shared with the laptop app's identity.js):
 * an EC P-256 key and a self-signed X.509 certificate, created on first run and kept in
 * app-private storage. Peers recognise each other by [fingerprint] = lower-case hex SHA-256 of
 * the DER certificate. The certificate is built by hand with the exact structure the laptop
 * app uses, so no extra library is needed.
 */
class Identity private constructor(
    val privateKey: PrivateKey,
    val certificate: X509Certificate,
    val certDer: ByteArray
) {
    val fingerprint: String = fingerprintOf(certDer)

    /** Server side (incoming): any valid self-signed client certificate; policy checks the fingerprint. */
    val serverContext: SSLContext by lazy { context(AnyPeerTrust) }

    /** Client side (outgoing): the receiver must present the certificate with [expectFp]. */
    fun clientContext(expectFp: String): SSLContext = context(PinnedTrust(expectFp))

    private fun context(trust: X509ExtendedTrustManager): SSLContext {
        val ks = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
            load(null, null)
            setKeyEntry(ALIAS, privateKey, CharArray(0), arrayOf(certificate))
        }
        val kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply { init(ks, CharArray(0)) }
        return SSLContext.getInstance("TLS").apply { init(kmf.keyManagers, arrayOf(trust), SecureRandom()) }
    }

    companion object {
        private const val TAG = "Identity"
        private const val ALIAS = "onspot"
        private const val FILE = "identity.json"

        @Volatile private var cached: Identity? = null

        /** Loads this device's identity, creating and saving it on first run. */
        fun get(context: Context): Identity = cached ?: synchronized(this) {
            cached ?: loadOrCreate(File(context.applicationContext.noBackupFilesDir, FILE)).also { cached = it }
        }

        private fun loadOrCreate(file: File): Identity {
            try {
                if (file.exists()) {
                    val o = JSONObject(file.readText())
                    val keyDer = Base64.decode(o.getString("key"), Base64.NO_WRAP)
                    val certDer = Base64.decode(o.getString("cert"), Base64.NO_WRAP)
                    val key = KeyFactory.getInstance("EC").generatePrivate(PKCS8EncodedKeySpec(keyDer))
                    return Identity(key, parseCert(certDer), certDer)
                }
            } catch (e: Exception) {
                Log.e(TAG, "identity.json is unusable, creating a new identity", e)
            }
            val gen = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }
            val pair = gen.generateKeyPair()
            val certDer = selfSignedCertificate(pair.private, pair.public.encoded)
            val id = Identity(pair.private, parseCert(certDer), certDer)
            try {
                file.parentFile?.mkdirs()
                val tmp = File(file.parentFile, "$FILE.tmp")
                tmp.writeText(
                    JSONObject()
                        .put("key", Base64.encodeToString(pair.private.encoded, Base64.NO_WRAP))
                        .put("cert", Base64.encodeToString(certDer, Base64.NO_WRAP))
                        .toString()
                )
                if (!tmp.renameTo(file)) { file.delete(); tmp.renameTo(file) }
            } catch (e: Exception) {
                Log.e(TAG, "could not save identity", e)
            }
            return id
        }

        private fun parseCert(der: ByteArray): X509Certificate =
            CertificateFactory.getInstance("X.509").generateCertificate(ByteArrayInputStream(der)) as X509Certificate

        fun fingerprintOf(certDer: ByteArray): String =
            MessageDigest.getInstance("SHA-256").digest(certDer).joinToString("") { "%02x".format(it) }

        private val FP = Regex("^[0-9a-f]{64}$")
        fun isFingerprint(s: String?): Boolean = s != null && FP.matches(s)

        /**
         * The 6-digit code both devices show while pairing: first 4 bytes of
         * SHA-256(sorted fingerprints concatenated) as a big-endian number, mod 1,000,000.
         */
        fun pairingCode(fpA: String, fpB: String): String {
            val (a, b) = listOf(fpA.lowercase(), fpB.lowercase()).sorted()
            val h = MessageDigest.getInstance("SHA-256").digest((a + b).toByteArray(Charsets.UTF_8))
            val n = ((h[0].toLong() and 0xFF) shl 24) or ((h[1].toLong() and 0xFF) shl 16) or
                ((h[2].toLong() and 0xFF) shl 8) or (h[3].toLong() and 0xFF)
            return (n % 1_000_000).toString().padStart(6, '0')
        }

        // ---- minimal DER encoder (same layout as identity.js) -------------------------------
        private fun derLength(n: Int): ByteArray {
            if (n < 0x80) return byteArrayOf(n.toByte())
            val bytes = ArrayList<Byte>()
            var v = n
            while (v > 0) { bytes.add(0, (v and 0xFF).toByte()); v = v ushr 8 }
            return byteArrayOf((0x80 or bytes.size).toByte()) + bytes.toByteArray()
        }

        private fun tlv(tag: Int, vararg parts: ByteArray): ByteArray {
            val body = ByteArrayOutputStream().apply { parts.forEach { write(it) } }.toByteArray()
            return byteArrayOf(tag.toByte()) + derLength(body.size) + body
        }

        private fun seq(vararg p: ByteArray) = tlv(0x30, *p)
        private fun set(vararg p: ByteArray) = tlv(0x31, *p)
        private fun utf8(s: String) = tlv(0x0c, s.toByteArray(Charsets.UTF_8))
        private fun utcTime(s: String) = tlv(0x17, s.toByteArray(Charsets.US_ASCII))
        private fun oid(vararg b: Int) = tlv(0x06, ByteArray(b.size) { b[it].toByte() })
        private val OID_ECDSA_SHA256 = intArrayOf(0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02)
        private val OID_COMMON_NAME = intArrayOf(0x55, 0x04, 0x03)

        /** DER X.509 v3 certificate, self-signed, valid 2024-01-01 .. 2049-12-31. */
        fun selfSignedCertificate(key: PrivateKey, spki: ByteArray, commonName: String = "OnSpot"): ByteArray {
            val name = seq(set(seq(oid(*OID_COMMON_NAME), utf8(commonName))))
            val serial = ByteArray(16).also { SecureRandom().nextBytes(it) }
            serial[0] = (serial[0].toInt() and 0x7f).toByte() // positive
            if (serial[0].toInt() == 0) serial[0] = 1 // minimal encoding
            val algorithm = seq(oid(*OID_ECDSA_SHA256))
            val tbs = seq(
                tlv(0xa0, tlv(0x02, byteArrayOf(2))), // version v3
                tlv(0x02, serial),
                algorithm,
                name,
                seq(utcTime("240101000000Z"), utcTime("491231235959Z")),
                name,
                spki
            )
            val signature = Signature.getInstance("SHA256withECDSA").run {
                initSign(key); update(tbs); sign() // DER-encoded ECDSA signature
            }
            return seq(tbs, algorithm, tlv(0x03, byteArrayOf(0), signature))
        }
    }
}

/** Checks a peer's certificate is a well-formed, correctly self-signed certificate. */
private fun checkSelfSigned(chain: Array<out X509Certificate>?) {
    val cert = chain?.firstOrNull() ?: throw CertificateException("No certificate")
    try {
        cert.verify(cert.publicKey)
    } catch (e: Exception) {
        throw CertificateException("Certificate signature is invalid", e)
    }
}

/**
 * Incoming connections: OnSpot devices use self-signed certificates, so there is no CA to check.
 * The certificate must be validly self-signed; who may do what is then decided by its
 * fingerprint (only paired devices may send anything but a pairing request).
 */
private object AnyPeerTrust : X509ExtendedTrustManager() {
    override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) = checkSelfSigned(chain)
    override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?, socket: Socket?) = checkSelfSigned(chain)
    override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?, engine: SSLEngine?) = checkSelfSigned(chain)
    override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) =
        throw CertificateException("Not used for outgoing connections")
    override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?, socket: Socket?) =
        throw CertificateException("Not used for outgoing connections")
    override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?, engine: SSLEngine?) =
        throw CertificateException("Not used for outgoing connections")
    override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
}

/**
 * Outgoing connections: the receiver must present exactly the certificate it announced in
 * discovery (or that we paired with). Anything else fails the handshake before a byte is sent.
 */
private class PinnedTrust(private val expectFp: String) : X509ExtendedTrustManager() {
    private fun check(chain: Array<out X509Certificate>?) {
        checkSelfSigned(chain)
        val fp = Identity.fingerprintOf(chain!!.first().encoded)
        if (fp != expectFp) throw KeyMismatchException()
    }
    override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) = check(chain)
    override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?, socket: Socket?) = check(chain)
    override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?, engine: SSLEngine?) = check(chain)
    override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) =
        throw CertificateException("Not used for incoming connections")
    override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?, socket: Socket?) =
        throw CertificateException("Not used for incoming connections")
    override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?, engine: SSLEngine?) =
        throw CertificateException("Not used for incoming connections")
    override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
}

class KeyMismatchException : CertificateException("This device's security key has changed. Pair with it again.")
