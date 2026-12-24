// Synced from desktop/agent by build-agent.js --sync-android. Edit it there.
package com.beyondzero.onspot.desk;

import android.annotation.SuppressLint;
import android.util.Base64;

import java.io.ByteArrayInputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.security.KeyFactory;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.security.spec.PKCS8EncodedKeySpec;

import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLServerSocket;

/**
 * Direct Wi-Fi links: an encrypted (TLS) socket on the phone's network so video and sound skip the
 * adb tunnel. The PC makes a throw-away key and certificate for each session, hands them over the
 * already-trusted adb control link, and pins that exact certificate when it connects. Every link
 * still has to start with the session token.
 */
@SuppressLint("NewApi")
final class DirectLink {
    interface Handler { void onLink(Socket s); }

    private SSLServerSocket server;

    int listen(String certB64, String keyB64, final Handler handler) throws Exception {
        CertificateFactory cf = CertificateFactory.getInstance("X.509");
        Certificate cert = cf.generateCertificate(new ByteArrayInputStream(Base64.decode(certB64, Base64.DEFAULT)));
        PrivateKey key = KeyFactory.getInstance("EC").generatePrivate(new PKCS8EncodedKeySpec(Base64.decode(keyB64, Base64.DEFAULT)));
        char[] pass = "onspot".toCharArray();
        KeyStore ks = KeyStore.getInstance(KeyStore.getDefaultType());
        ks.load(null, null);
        ks.setKeyEntry("desk", key, pass, new Certificate[]{cert});
        KeyManagerFactory kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
        kmf.init(ks, pass);
        SSLContext ctx = SSLContext.getInstance("TLS");
        ctx.init(kmf.getKeyManagers(), null, null);
        server = (SSLServerSocket) ctx.getServerSocketFactory().createServerSocket();
        server.setReuseAddress(true);
        server.bind(new InetSocketAddress(0), 8);
        Thread t = new Thread(() -> {
            while (true) {
                try {
                    final Socket s = server.accept();
                    s.setTcpNoDelay(true);
                    Thread l = new Thread(() -> handler.onLink(s), "direct-link");
                    l.setDaemon(true);
                    l.start();
                } catch (Exception e) {
                    return;
                }
            }
        }, "direct-accept");
        t.setDaemon(true);
        t.start();
        return server.getLocalPort();
    }

    void close() {
        try { if (server != null) server.close(); } catch (Exception ignored) { }
    }
}
