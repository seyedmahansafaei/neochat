package com.neoaurora.neochat

import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class NetTest {
    private val web = MockWebServer()

    @After fun stop() = web.shutdown()

    private fun selfSigned(name: String): HeldCertificate {
        val cert = HeldCertificate.Builder().addSubjectAlternativeName(name).build()
        web.useHttps(HandshakeCertificates.Builder().heldCertificate(cert).build().sslSocketFactory(), false)
        return cert
    }

    private fun origin() = "https://localhost:${web.port}"
    private val config = """{"appName":"NeoChat","registration":"open","version":"2.9.3"}"""

    @Test fun addresses() {
        assertEquals("https://chat.example.com", Net.parseServer(" chat.example.com "))
        assertEquals("https://chat.example.com", Net.parseServer("http://Chat.Example.com/login?x=1"))
        assertEquals("https://10.0.0.5:8443", Net.parseServer("https://10.0.0.5:8443/"))
        assertEquals("https://10.0.0.5:8443", Net.parseServer("۱۰.۰.۰.۵:۸۴۴۳"))
        assertEquals("https://[2001:db8::1]:8443", Net.parseServer("[2001:db8::1]:8443"))
        for (bad in listOf("", "hello", "a b.com", "ftp://x.com", "javascript://x.com", "user:pw@x.com", "https://"))
            assertNull(bad, Net.parseServer(bad))
    }

    @Test fun origins() {
        assertTrue(Net.sameOrigin("https://a.com/x", "https://a.com"))
        for (other in listOf("https://a.com:8443/", "https://a.com.evil.com/", "https://a.com@evil.com/", "http://a.com/", "about:blank"))
            assertFalse(other, Net.sameOrigin(other, "https://a.com"))
        assertFalse(Net.sameOrigin("https://a.com", ""))
    }

    @Test fun selfSignedNeedsItsOwnPin() {
        val cert = selfSigned("localhost")
        repeat(3) { web.enqueue(MockResponse().setBody(config)) }
        val hash = Net.sha256(cert.certificate)
        assertEquals(Net.Check.UnknownCert(hash), Net.check(origin(), ""))
        assertEquals(Net.Check.UnknownCert(hash), Net.check(origin(), "00".repeat(32)))
        assertEquals(Net.Check.Ok(origin()), Net.check(origin(), hash))
    }

    @Test fun pinnedCertificateMayHaveAnotherName() {
        val cert = selfSigned("other.example")
        web.enqueue(MockResponse().setBody(config))
        assertEquals(Net.Check.Ok(origin()), Net.check(origin(), Net.sha256(cert.certificate)))
    }

    @Test fun otherSitesAreNotNeoChat() {
        val pin = Net.sha256(selfSigned("localhost").certificate)
        web.enqueue(MockResponse().setBody("<html>hello</html>"))
        assertEquals(Net.Check.NotNeoChat, Net.check(origin(), pin))
        web.shutdown()
        assertEquals(Net.Check.Unreachable, Net.check(origin(), pin))
    }

    @Test fun fileNames() {
        assertEquals("a_b.pdf", Files.cleanName("../../x/a:b.pdf", "application/pdf"))
        assertEquals("گزارش.pdf", Files.cleanName("گزارش.pdf", ""))
        assertEquals("profile", Files.cleanName(".profile", ""))
        assertTrue(Files.cleanName("x".repeat(500) + ".jpg", "").let { it.length == 124 && it.endsWith(".jpg") })
        assertEquals("نامه.pdf", Files.nameFrom("https://a/media/1?dl=1", "attachment; filename=\"_.pdf\"; filename*=UTF-8''%D9%86%D8%A7%D9%85%D9%87.pdf", "application/pdf"))
    }
}
