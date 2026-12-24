package com.beyondzero.onspot

import com.beyondzero.onspot.data.security.Identity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.security.KeyPairGenerator
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec

/** Protocol 2 must agree byte-for-byte with the laptop app (src/core/identity.js). */
class IdentityTest {
    @Test
    fun pairingCodeMatchesTheLaptopApp() {
        // Vectors computed with the laptop app's pairingCode().
        val a = "a".repeat(64)
        val b = "0123456789abcdef".repeat(4)
        assertEquals("775374", Identity.pairingCode(a, b))
        assertEquals("775374", Identity.pairingCode(b, a)) // order doesn't matter
        assertEquals("176856", Identity.pairingCode("f".repeat(64), "1".repeat(64)))
    }

    @Test
    fun selfSignedCertificateIsValidAndVerifiable() {
        val pair = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
        val der = Identity.selfSignedCertificate(pair.private, pair.public.encoded)
        val cert = CertificateFactory.getInstance("X.509").generateCertificate(ByteArrayInputStream(der)) as X509Certificate
        cert.verify(cert.publicKey) // correctly self-signed
        assertEquals(3, cert.version)
        assertEquals("SHA256withECDSA", cert.sigAlgName)
        assertTrue(cert.subjectX500Principal.name.contains("CN=OnSpot"))
        assertEquals(pair.public, cert.publicKey)
        val fp = Identity.fingerprintOf(der)
        assertTrue(Identity.isFingerprint(fp))
    }
}
