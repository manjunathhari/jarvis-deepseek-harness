package com.manjunathhari.dan

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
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
            tappable = true, editable = true, checkable = false, checked = false, scrollable = false,
            selected = false, enabled = true, password = true)!!
        assertEquals("", e.text)
        assertTrue("password" in e.flags)
        assertTrue(!DanHandsRules.screenJson("X", listOf(e)).contains("hunter2"))
    }

    @Test fun gluedAndCamelCaseMoneyWordsAndForeignBanks() {
        assertNotNull(DanHandsRules.blockReason("com.example.app", "GPay", own))
        assertNotNull(DanHandsRules.blockReason("com.example.mynetbank", "Example", own))
        assertNotNull(DanHandsRules.blockReason("com.example.app", "PhonePe Business", own))
        assertNotNull(DanHandsRules.blockReason("com.example.app", "QuickPayNow", own))
        assertNotNull(DanHandsRules.blockReason("com.revolut.revolut", "Revolut", own))
        assertNotNull(DanHandsRules.blockReason("com.paypal.android.p2pmobile", "PayPal", own))
        assertNull(DanHandsRules.blockReason("in.juspay.nammayatri", "Namma Yatri", own))
    }

    @Test fun passwordLabelHintAndCodeBoxesStayOnThePhone() {
        val pw = DanHandsRules.element("android.widget.EditText", "x", "value 1234", "hint 5678", null,
            true, true, false, false, false, false, true, true)!!
        assertEquals("", pw.text); assertEquals("", pw.desc); assertEquals("", pw.hint)
        val otp = DanHandsRules.element("android.widget.EditText", "482913", null, "Enter OTP", "com.x:id/otp_box",
            true, true, false, false, false, false, true, false)!!
        assertEquals("", otp.text)
        assertTrue("code" in otp.flags)
        val digits = DanHandsRules.element("android.widget.EditText", "4829", null, null, null,
            true, true, false, false, false, false, true, false)!!
        assertEquals("", digits.text)
        // An ordinary box keeps its text; a label that is not on an editable box is kept.
        val pickup = DanHandsRules.element("android.widget.EditText", "MG Road", null, "Pickup", "com.x:id/pickup",
            true, true, false, false, false, false, true, false)!!
        assertEquals("MG Road", pickup.text)
        val fare = DanHandsRules.element("android.widget.TextView", "123", null, null, null,
            false, false, false, false, false, false, true, false)!!
        assertEquals("123", fare.text)
        assertTrue(DanHandsRules.screenJson("Rapido", listOf(fare), pkg = "com.rapido.passenger").contains("\"pkg\":\"com.rapido.passenger\""))
    }

    @Test fun screenFitsTheFrameAfterItsQuotesAreEscapedAgain() {
        val many = (1..300).map { DanHandsRules.Element("TextView", "\"\"\"\"\"\"\"\"\"\" $it", "", "", "", listOf("tap")) }
        val json = DanHandsRules.screenJson("Swiggy", many)
        assertTrue(DanHandsRules.wireBytes(json) <= 56 * 1024)
        assertEquals(DanHandsRules.wireBytes("a\"b\\"), 6)
    }

    @Test fun tappableMarksTheTapFlagAndAWordlessTapTargetBorrowsALabel() {
        // Not tappable and no words: nothing to say, nothing to do -> dropped.
        assertNull(DanHandsRules.element("android.view.View", null, null, null, null,
            false, false, false, false, false, false, true, false))
        // A word-less tappable wrapper (an icon button) borrows a short label from inside it.
        val icon = DanHandsRules.element("android.widget.FrameLayout", null, null, null, "com.x:id/fab",
            true, false, false, false, false, false, true, false, fallbackLabel = "Confirm ride")!!
        assertTrue("tap" in icon.flags)
        assertEquals("Confirm ride", icon.desc)
        // A node with its own words keeps them; the borrowed label is not used.
        val named = DanHandsRules.element("android.widget.Button", "Book", null, null, null,
            true, false, false, false, false, false, true, false, fallbackLabel = "ignored")!!
        assertEquals("Book", named.text)
        assertEquals("", named.desc)
        // A password box never borrows a label from inside it.
        val pw = DanHandsRules.element("android.widget.EditText", null, null, null, "com.x:id/pw",
            true, true, false, false, false, false, true, true, fallbackLabel = "secret")!!
        assertEquals("", pw.desc)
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

    @Test fun finalButtonsAreNeverTapped() {
        for (w in listOf("Book", "Book Bike", "BookNow", "Confirm booking", "CONFIRM PICKUP", "Pay ₹62", "Pay45",
            "Place order", "Buy now", "Proceed to checkout", "Cancel ride", "Cancellation", "Send", "Sign in", "Login",
            "Log out", "Verify", "Get OTP", "Request UberGo", "Swipe to book", "Add money", "Subscribe", "Delete account",
            "com.rapido:id/btn_confirm_ride", "बुक करें", "भुगतान करें")) {
            assertTrue(DanHandsRules.isFinal(listOf(w)), w)
        }
        for (w in listOf("Bike ₹62", "Auto", "Where to?", "My bookings", "Facebook", "Paytm", "Orders",
            "Add to cart", "Search", "Home", "Repay", "Booker", "Tipsy", "Sender")) {
            assertFalse(DanHandsRules.isFinal(listOf(w)), w)
        }
        assertTrue(DanHandsRules.isFinal(listOf("Payments")))
        assertTrue(DanHandsRules.isFinal(listOf(null, "₹62", "Book Mini")))
        assertFalse(DanHandsRules.isFinal(listOf(null, "", "  ")))
    }

    @Test fun typingIsShortPlainAndNeverACardNumber() {
        assertNull(DanHandsRules.typeRefusal("MG Road, Bengaluru"))
        assertNull(DanHandsRules.typeRefusal("560001"))
        assertNull(DanHandsRules.typeRefusal("98450 12345"))
        assertEquals("BAD_TEXT", DanHandsRules.typeRefusal(""))
        assertEquals("BAD_TEXT", DanHandsRules.typeRefusal("x".repeat(201)))
        assertEquals("BAD_TEXT", DanHandsRules.typeRefusal("a\nb"))
        assertEquals("SECRET_TEXT", DanHandsRules.typeRefusal("4111 1111 1111 1111"))
        assertEquals("SECRET_TEXT", DanHandsRules.typeRefusal("card 4111-1111-1111-1111"))
    }

    @Test fun lookNumbersEveryElementAndSaysWhatWasDone() {
        val els = listOf(DanHandsRules.Element("Button", "Bike", "", "", "", listOf("tap")), DanHandsRules.Element("TextView", "₹62", "", "", "", emptyList()))
        val json = DanHandsRules.screenJson("Rapido", els, did = "tap")
        assertTrue(json.contains("\"did\":\"tap\""))
        assertTrue(json.contains("{\"n\":1,\"r\":\"Button\""))
        assertTrue(json.contains("{\"n\":2,\"r\":\"TextView\""))
    }

    @Test fun userOnlyButtonsStayTheUsersEvenWithAYes() {
        for (b in listOf("Sign in", "Log out", "Verify", "Enter OTP", "Send", "Delete account", "Add money", "Recharge", "I agree", "Accept", "Submit", "btn_sign_up")) {
            assertTrue(DanHandsRules.isUserOnly(listOf(b)), b)
            assertTrue(DanHandsRules.isFinal(listOf(b)), b)
        }
        for (b in listOf("Book Bike", "Confirm ride", "Pay ₹62", "Place order", "Cancel ride", "Proceed to pay", "Sender name", "Deleted items")) {
            assertFalse(DanHandsRules.isUserOnly(listOf(b)), b)
        }
    }

    @Test fun pricesAreReadAsWritten() {
        assertEquals(listOf("₹62", "Rs1,180", "₹99.50"), DanHandsRules.prices(listOf("Bike ₹62", null, "Auto Rs 1,180 · Cab ₹99.50")))
        assertEquals(listOf("INR450", "$12"), DanHandsRules.prices(listOf("INR 450", "about $12")))
        assertEquals(emptyList<String>(), DanHandsRules.prices(listOf("5 min away", "hours 5", "Mrs 12 Street")))
    }

    @Test fun noteIsOneShortLine() {
        assertEquals("Bike to MG Road", DanHandsRules.note("  Bike\nto \u2028MG   Road "))
        assertEquals(160, DanHandsRules.note("a".repeat(400)).length)
    }

    @Test fun theYesBoxDecidesOnceWhicheverComesFirst() {
        val late = DanHandsRules.Decision()
        assertTrue(late.take(DanHandsRules.Decision.Kind.TIMEOUT))
        assertFalse(late.take(DanHandsRules.Decision.Kind.YES), "a Yes after the minute ran out taps nothing")
        assertEquals(DanHandsRules.Decision.Kind.TIMEOUT, late.taken)
        val yes = DanHandsRules.Decision()
        assertTrue(yes.take(DanHandsRules.Decision.Kind.YES))
        assertFalse(yes.take(DanHandsRules.Decision.Kind.TIMEOUT), "the timeout after a Yes says nothing")
        assertFalse(yes.take(DanHandsRules.Decision.Kind.NO))
        assertEquals(DanHandsRules.Decision.Kind.YES, yes.taken)
    }

    @Test fun theButtonMustBeTheOneTheBoxNamed() {
        val asked = DanHandsRules.ButtonId(listOf("Book Bike", "₹62"), "com.rapido:id/btn", "android.widget.Button")
        assertEquals(asked, DanHandsRules.ButtonId(listOf("Book Bike", "₹62"), "com.rapido:id/btn", "android.widget.Button"))
        assertNotEquals(asked, asked.copy(words = listOf("Cancel ride", "₹62")))
        assertNotEquals(asked, asked.copy(viewId = "com.rapido:id/btn_cancel"))
        assertEquals(60, DanHandsRules.prices((1..60).map { "₹$it" }).size)
    }

    // ── Short plans (phone_run) ───────────────────────────────────────────────

    private fun el(text: String = "", hint: String = "", id: String = "", flags: List<String> = listOf("tap"), desc: String = "") =
        DanHandsRules.Element("View", text, desc, hint, id, flags)

    @Test fun planShape() {
        val ok = listOf(
            DanHandsRules.PlanStep("type", ref = 1, text = "MG Road", expect = "MG Road Metro"),
            DanHandsRules.PlanStep("tap", find = "MG Road Metro Station"),
            DanHandsRules.PlanStep("scroll", dir = "down"),
            DanHandsRules.PlanStep("back"),
        )
        assertNull(DanHandsRules.planRefusal(ok))
        assertEquals("BAD_PLAN", DanHandsRules.planRefusal(emptyList()))
        assertEquals("BAD_PLAN", DanHandsRules.planRefusal(List(6) { DanHandsRules.PlanStep("back") }))
        assertEquals("BAD_PLAN", DanHandsRules.planRefusal(listOf(DanHandsRules.PlanStep("press", ref = 1))))
        // A number only on the first step; tap and type name their item; back names none.
        assertEquals("BAD_PLAN", DanHandsRules.planRefusal(listOf(DanHandsRules.PlanStep("back"), DanHandsRules.PlanStep("tap", ref = 2))))
        assertEquals("BAD_PLAN", DanHandsRules.planRefusal(listOf(DanHandsRules.PlanStep("tap"))))
        assertEquals("BAD_PLAN", DanHandsRules.planRefusal(listOf(DanHandsRules.PlanStep("tap", ref = 2, find = "x"))))
        assertEquals("BAD_PLAN", DanHandsRules.planRefusal(listOf(DanHandsRules.PlanStep("back", find = "x"))))
        assertEquals("BAD_PLAN", DanHandsRules.planRefusal(listOf(DanHandsRules.PlanStep("tap", find = "a\nb"))))
        assertEquals("BAD_PLAN", DanHandsRules.planRefusal(listOf(DanHandsRules.PlanStep("tap", find = "x".repeat(81)))))
        assertEquals("BAD_PLAN", DanHandsRules.planRefusal(listOf(DanHandsRules.PlanStep("tap", find = "x", text = "y"))))
        assertEquals("BAD_PLAN", DanHandsRules.planRefusal(listOf(DanHandsRules.PlanStep("scroll", dir = "left"))))
    }

    @Test fun planNeverNamesAFinalButtonOrBreaksTypingRules() {
        assertEquals("FINAL_BUTTON", DanHandsRules.planRefusal(listOf(DanHandsRules.PlanStep("back"), DanHandsRules.PlanStep("tap", find = "Book Bike"))))
        assertEquals("FINAL_BUTTON", DanHandsRules.planRefusal(listOf(DanHandsRules.PlanStep("tap", find = "Confirm pickup"))))
        assertEquals("SECRET_TEXT", DanHandsRules.planRefusal(listOf(DanHandsRules.PlanStep("type", find = "Card", text = "4111 1111 1111 1111"))))
        assertEquals("BAD_TEXT", DanHandsRules.planRefusal(listOf(DanHandsRules.PlanStep("type", find = "Where to?", text = ""))))
    }

    @Test fun findIsExactAndNeverGuesses() {
        val screen = listOf(
            el(hint = "Where to?", flags = listOf("edit")),
            el(text = "MG Road Metro Station"),
            el(text = "MG Road"),
            el(text = "Bike"), el(desc = "bike"),
            el(id = "drop_box", flags = listOf("edit")),
        )
        assertEquals(listOf(0), DanHandsRules.findMatches(screen, "where  to?", editable = true))
        // Exact words only: "MG Road" is not "MG Road Metro Station".
        assertEquals(listOf(2), DanHandsRules.findMatches(screen, "MG Road", editable = false))
        assertEquals(emptyList(), DanHandsRules.findMatches(screen, "MG", editable = false))
        // Two items say it: the phone stops (AMBIGUOUS) rather than pick one.
        assertEquals(2, DanHandsRules.findMatches(screen, "Bike", editable = false).size)
        // Typing finds only boxes.
        assertEquals(emptyList(), DanHandsRules.findMatches(screen, "MG Road", editable = true))
        assertEquals(listOf(5), DanHandsRules.findMatches(screen, "drop_box", editable = true))
        assertEquals(emptyList(), DanHandsRules.findMatches(screen, "  ", editable = false))
    }

    @Test fun expectedWordsAndSettling() {
        val screen = listOf(el(text = "Choose a ride"), el(text = "Bike  ₹62"))
        assertTrue(DanHandsRules.expectMet(screen, ""))
        assertTrue(DanHandsRules.expectMet(screen, "bike"))
        assertTrue(DanHandsRules.expectMet(screen, "choose a ride"))
        assertFalse(DanHandsRules.expectMet(screen, "Auto"))
        // Settled: not before the minimum, then after a quiet spell, and always at the cap.
        assertFalse(DanHandsRules.settled(now = 1100, start = 1000, lastEvent = 0))
        assertTrue(DanHandsRules.settled(now = 1300, start = 1000, lastEvent = 0))
        assertFalse(DanHandsRules.settled(now = 1300, start = 1000, lastEvent = 1200))
        assertTrue(DanHandsRules.settled(now = 1500, start = 1000, lastEvent = 1200))
        assertTrue(DanHandsRules.settled(now = 3500, start = 1000, lastEvent = 3490))
    }

    @Test fun runLogAndScreen() {
        val log = DanHandsRules.ranJson(listOf(Triple(1, "type", null), Triple(2, "tap", "NOT_FOUND")))
        assertEquals("[{\"i\":1,\"do\":\"type\",\"ok\":true},{\"i\":2,\"do\":\"tap\",\"error\":\"NOT_FOUND\"}]", log)
        val json = DanHandsRules.screenJson("Rapido", listOf(el(text = "Bike")), pkg = "com.rapido.passenger", did = "run", ran = log)
        assertTrue(json.startsWith("{\"app\":\"Rapido\",\"pkg\":\"com.rapido.passenger\",\"did\":\"run\",\"ran\":[{"))
    }

    @Test fun baseHashIsStableAndChangesWithTheScreen() {
        val a = listOf(el(text = "Bike ₹62"), el(hint = "Where to?", id = "drop", flags = listOf("edit")))
        // The same screen hashes the same every time, and is short hex (Phase A snapshot base).
        val h = DanHandsRules.baseHash(a)
        assertEquals(h, DanHandsRules.baseHash(a))
        assertTrue(h.isNotEmpty() && h.all { it in "0123456789abcdef" } && h.length <= 16, h)
        assertTrue(DanHandsRules.sameScreen(a, listOf(el(text = "Bike ₹62"), el(hint = "Where to?", id = "drop", flags = listOf("edit")))))
        // Any change to what is on screen changes the fingerprint: a price, an id, the flags, the order.
        assertNotEquals(h, DanHandsRules.baseHash(listOf(el(text = "Bike ₹70"), el(hint = "Where to?", id = "drop", flags = listOf("edit")))))
        assertNotEquals(h, DanHandsRules.baseHash(listOf(el(hint = "Where to?", id = "drop", flags = listOf("edit")), el(text = "Bike ₹62"))))
        assertNotEquals(h, DanHandsRules.baseHash(a.drop(1)))
        assertFalse(DanHandsRules.sameScreen(a, a.drop(1)))
        // The fingerprint carries no screen text, so it is safe to send and log.
        assertFalse(h.contains("Bike"))
    }

    @Test fun screenJsonCarriesTheBase() {
        val json = DanHandsRules.screenJson("Rapido", listOf(el(text = "Bike")), pkg = "com.rapido.passenger", base = "9f3a1c")
        assertTrue(json.contains("\"base\":\"9f3a1c\""), json)
        // No base given, no base field (old behaviour, e.g. the map off).
        assertFalse(DanHandsRules.screenJson("Rapido", listOf(el(text = "Bike"))).contains("\"base\""))
    }
}
