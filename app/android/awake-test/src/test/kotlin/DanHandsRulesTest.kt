package com.manjunathhari.dan

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class DanHandsRulesTest {
    private val own = "com.manjunathhari.dan"

    @Test fun ridesAndShoppingMayGoInTheFolder() {
        assertNull(DanHandsRules.blockReason("com.rapido.passenger", "Rapido", own))
        assertNull(DanHandsRules.blockReason("in.juspay.nammayatri", "Namma Yatri", own))
        assertNull(DanHandsRules.blockReason("com.ubercab", "Uber", own))
        assertNull(DanHandsRules.blockReason("in.swiggy.android", "Swiggy", own))
    }

    @Test fun ownAppSystemMoneyAndMessagesNever() {
        assertEquals("Dan's own app", DanHandsRules.blockReason(own, "Dan", own))
        for (pkg in listOf("com.android.settings", "com.android.vending", "com.phonepe.app", "com.whatsapp",
            "com.google.android.gm", "com.google.android.apps.nbu.paisa.user", "com.tailscale.ipn")) {
            assertNotNull(DanHandsRules.blockReason(pkg, "x", own), pkg)
        }
        // Unknown banks and wallets by their words, in the package or the name.
        assertNotNull(DanHandsRules.blockReason("com.example.netbanking", "Example", own))
        assertNotNull(DanHandsRules.blockReason("com.example.app", "Example Bank", own))
        assertNotNull(DanHandsRules.blockReason("com.example.app", "Super Wallet", own))
        assertNotNull(DanHandsRules.blockReason("com.example.upi", "Example", own))
        assertNotNull(DanHandsRules.blockReason("com.example.app", "Messages", own))
        // A word inside another word is not a match ("paytm" is listed by name; "display" is fine).
        assertNull(DanHandsRules.blockReason("com.example.display", "Display Tools", own))
    }

    @Test fun passwordTextNeverLeaves() {
        val e = DanHandsRules.element("android.widget.EditText", "hunter2", null, "Password", "com.x:id/pw",
            clickable = true, editable = true, checkable = false, checked = false, scrollable = false,
            selected = false, enabled = true, password = true)!!
        assertEquals("", e.text)
        assertTrue("password" in e.flags)
        assertTrue(!DanHandsRules.screenJson("X", listOf(e)).contains("hunter2"))
    }

    @Test fun emptyElementsAreDroppedAndRolesAreShort() {
        assertNull(DanHandsRules.element("android.widget.FrameLayout", null, null, null, null,
            false, false, false, false, false, false, true, false))
        val b = DanHandsRules.element("android.widget.Button", "  Book\n Mini ", null, null, "com.rapido:id/book",
            true, false, false, false, false, false, true, false)!!
        assertEquals("Button", b.role)
        assertEquals("Book Mini", b.text)
        assertEquals("book", b.id)
        assertEquals(listOf("tap"), b.flags)
    }

    @Test fun screenJsonIsValidAndCutToFit() {
        val many = (1..500).map { DanHandsRules.Element("TextView", "item \"$it\" \\  ", "", "", "", emptyList()) }
        val json = DanHandsRules.screenJson("Rapido", many, maxBytes = 4000)
        assertTrue(json.toByteArray().size <= 4000)
        assertTrue(json.startsWith("{\"app\":\"Rapido\",\"elements\":["))
        val kept = Regex("\"r\":").findAll(json).count()
        assertTrue(json.endsWith("],\"more\":${500 - kept}}"))
        assertTrue(json.contains("\\\"1\\\"") && json.contains("\\\\") && json.contains("\\u2028"))
    }
}
