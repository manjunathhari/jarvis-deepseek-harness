package com.manjunathhari.dan

/**
 * The rules of Dan's hands on the phone (docs/phone-hands.md), with no Android calls in them so
 * they can be unit-tested on a plain JVM (app/android/awake-test). DanHands (the accessibility
 * service) asks these which apps may go in "Dan's apps", how a screen element is described,
 * and how a screen is cut to fit the frame.
 *
 * - Never in the folder: Dan's own app (he must never tap his own cards), Android's settings,
 *   installers and permission screens, the Play Store, the lock screen and system UI, banking,
 *   UPI, wallets and trading, password managers and authenticators, messaging and mail. Known
 *   packages by name, the rest by words in the package or the app's name. This is a best effort:
 *   the user choosing the apps is the first wall; this catches a slip.
 * - A password field's text never leaves the phone.
 * - Phase 2: Dan may tap, type and scroll, but never a final button: one whose words (its own,
 *   or any inside the thing that would be tapped) book, pay, order, buy, cancel, send, sign in,
 *   verify or delete ([isFinal]). The user taps those. Nothing is typed on a login screen, in a
 *   password box or in a box that takes a code ([typeRefusal] and DanHands).
 */
object DanHandsRules {
    /** Packages that never go in the folder, whatever they are called. */
    val BLOCKED_PACKAGES: Set<String> = setOf(
        // Android itself
        "com.android.settings", "com.android.systemui", "com.android.vending", "com.android.packageinstaller",
        "com.google.android.packageinstaller", "com.google.android.permissioncontroller", "com.android.permissioncontroller",
        "com.google.android.gms", "com.google.android.gsf", "com.android.shell", "com.android.keychain",
        "com.google.android.apps.wellbeing", "com.samsung.android.lool", "com.coloros.safecenter", "com.miui.securitycenter",
        // UPI, wallets, banks
        "com.google.android.apps.nbu.paisa.user", "com.phonepe.app", "net.one97.paytm", "in.org.npci.upiapp",
        "in.amazon.mShop.android.shopping.pay", "com.mobikwik_new", "com.freecharge.android", "com.dreamplug.androidapp",
        "com.sbi.lotusintouch", "com.sbi.SBIFreedomPlus", "com.csam.icici.bank.imobile", "com.snapwork.hdfc",
        "com.axis.mobile", "com.msf.kbank.mobile", "com.kotak.mobile.banking", "com.infrasofttech.indianbank",
        "com.bankofbaroda.mconnect", "com.canarabank.mobility", "com.pnb.pnbone", "com.unionbankofindia.vyom",
        "com.idfcfirstbank.optimus", "com.yesbank.yesonline", "com.fss.indus", "com.zerodha.kite3", "com.nextbillion.groww",
        "com.msf.angelmobile", "com.upstox.pro",
        "com.paypal.android.p2pmobile", "com.venmo", "com.squareup.cash", "com.google.android.apps.walletnfcrel",
        "com.samsung.android.spay", "com.chase.sig.android", "com.infonow.bofa", "com.wf.wellsfargomobile",
        "com.konylabs.capitalone", "com.revolut.revolut", "co.uk.getmondo", "com.transferwise.android",
        "com.coinbase.android", "com.binance.dev", "com.citi.citimobile", "com.barclays.android.barclaysmobilebanking",
        // messaging and mail
        "com.whatsapp", "com.whatsapp.w4b", "org.telegram.messenger", "org.thoughtcrime.securesms",
        "com.google.android.apps.messaging", "com.android.mms", "com.samsung.android.messaging",
        "com.google.android.gm", "com.microsoft.office.outlook", "com.facebook.orca", "com.instagram.android",
        "com.google.android.dialer", "com.android.dialer", "com.android.contacts", "com.google.android.contacts",
        // passwords and codes
        "com.google.android.apps.authenticator2", "com.azure.authenticator", "com.x8bit.bitwarden",
        "com.lastpass.lpandroid", "com.agilebits.onepassword", "com.dashlane", "com.authy.authy",
        // the link to Dan
        "com.tailscale.ipn",
    )

    /** Words that mark an app as money, codes or messages, as whole words of its package or name. */
    private val BLOCKED_WORDS = Regex(
        "(?i)(^|[^a-z])(bank|banking|netbanking|upi|bhim|wallet|pay|paisa|loan|credit ?card|demat|trading|stocks?|broker|" +
            "mutual ?funds?|insurance|password|passwords|authenticator|vault|otp|messages|messenger|sms|mail|settings|installer)([^a-z]|$)",
    )

    /** Words that mark it even glued to others ("GPay", "netbank", "PhonePe", "mywallet"). */
    private val BLOCKED_INSIDE = Regex(
        "(?i)(bank|wallet|paisa|upi|gpay|phonepe|paytm|paypal|venmo|revolut|monzo|razorpay|mobikwik|freecharge|" +
            "password|authenticator|messenger|crypto|bitcoin|coinbase|binance)",
    )

    /** "GPayBusiness" -> "G Pay Business", so camel-case words count as words. */
    private fun words(s: String): String =
        s.replace(Regex("([a-z])([A-Z])"), "$1 $2").replace('.', ' ').replace('_', ' ').replace('-', ' ')

    /** Why this app may not go in Dan's apps, or null when it may. */
    fun blockReason(pkg: String, label: String, ownPackage: String): String? {
        if (pkg == ownPackage) return "Dan's own app"
        if (pkg in BLOCKED_PACKAGES) return "a protected app"
        if (pkg.startsWith("com.android.settings") || pkg.startsWith("com.android.systemui")) return "a system screen"
        if (BLOCKED_WORDS.containsMatchIn(words(pkg)) || BLOCKED_WORDS.containsMatchIn(words(label)) ||
            BLOCKED_INSIDE.containsMatchIn(pkg) || BLOCKED_INSIDE.containsMatchIn(label)) return "money, codes or messages"
        return null
    }

    /** One screen element as the phone describes it to Dan. */
    data class Element(
        val role: String,
        val text: String,
        val desc: String,
        val hint: String,
        val id: String,
        val flags: List<String>,
    )

    /** A view class name as a short role: android.widget.Button -> Button. */
    fun role(className: String?): String {
        val c = className ?: return "View"
        return c.substringAfterLast('.').substringAfterLast('$').take(24).ifEmpty { "View" }
    }

    /** The element, or null when it has nothing to say and nothing to do. */
    fun element(
        className: String?, text: CharSequence?, desc: CharSequence?, hint: CharSequence?, viewId: String?,
        tappable: Boolean, editable: Boolean, checkable: Boolean, checked: Boolean, scrollable: Boolean,
        selected: Boolean, enabled: Boolean, password: Boolean, fallbackLabel: String = "",
    ): Element? {
        val flags = mutableListOf<String>()
        // "tap" means a tap here lands (the node, or a parent of it, is clickable): it matches
        // what phone_do actually does, so Dan is marked only what he can really tap.
        if (tappable) flags.add("tap")
        if (editable) flags.add("edit")
        if (checkable) flags.add(if (checked) "checked" else "check")
        if (scrollable) flags.add("scroll")
        if (selected) flags.add("selected")
        if (!enabled) flags.add("off")
        if (password) flags.add("password")
        // A password box shows only that it is one: no text, label or hint (some apps put the
        // value in the label for screen readers). A box that looks like it takes a code or PIN
        // (its label, hint or id says so, or it holds 3 to 8 digits) shows no text either.
        val hiddenText = password || (editable && looksLikeCode(text, desc, hint, viewId))
        if (hiddenText && !password) flags.add("code")
        val t = if (hiddenText) "" else clean(text, 200)
        val h = if (password) "" else clean(hint, 80)
        val own = if (password) "" else clean(desc, 120)
        // An item with no words of its own (an icon button, a wrapper) borrows a short label from
        // the controls it holds, so Dan is never handed a bare, unlabelled "button" to tap blind.
        val d = if (own.isEmpty() && t.isEmpty() && h.isEmpty() && !hiddenText) clean(fallbackLabel, 120) else own
        val id = viewId?.substringAfter(":id/", viewId)?.take(60) ?: ""
        if (t.isEmpty() && d.isEmpty() && h.isEmpty() && (flags.isEmpty() || flags == listOf("off"))) return null
        return Element(role(className), t, d, h, id, flags)
    }

    private val CODE_WORDS = Regex("(?i)(otp|one.?time|passcode|mpin|cvv|cvc|verification|(^|[^a-z])(pin|code|upi)([^a-z]|$))")
    private val DIGITS = Regex("^[0-9 ]{3,12}$")

    /** An editable box that takes a one-time code, PIN or card code. */
    fun looksLikeCode(text: CharSequence?, desc: CharSequence?, hint: CharSequence?, viewId: String?): Boolean {
        val t = text?.toString()?.trim() ?: ""
        if (t.isNotEmpty() && DIGITS.matches(t) && t.count { it.isDigit() } in 3..8) return true
        return listOf(desc, hint, viewId?.substringAfter(":id/")).any { it != null && CODE_WORDS.containsMatchIn(it) }
    }

    private fun clean(s: CharSequence?, max: Int): String =
        s?.toString()?.replace(Regex("\\s+"), " ")?.trim()?.take(max) ?: ""

    /** JSON string escaping, so this stays free of org.json (not on a plain JVM). */
    fun quote(s: String): String {
        val b = StringBuilder("\"")
        for (ch in s) {
            when {
                ch == '"' -> b.append("\\\"")
                ch == '\\' -> b.append("\\\\")
                ch == '\n' -> b.append("\\n")
                ch == '\r' -> b.append("\\r")
                ch == '\t' -> b.append("\\t")
                ch < ' ' || ch == ' ' || ch == ' ' -> b.append(String.format("\\u%04x", ch.code))
                else -> b.append(ch)
            }
        }
        return b.append('"').toString()
    }

    /**
     * Words on a button that spends money, can't be undone, or signs in (phase 2 never taps these;
     * the relay keeps the same list). Whole words, case and camel case forgiven ("BookNow",
     * "btn_confirm_ride"), a few in Hindi too.
     */
    private val FINAL_WORDS = Regex(
        "(?iu)(^|[^\\p{L}\\p{M}])(book|book now|confirm\\p{L}*|pay|payment|payments|pay now|place order|order now|" +
            "buy|buy now|checkout|check out|purchase|subscribe|cancel\\p{L}*|send|donate|tip|add money|recharge|transfer|" +
            "delete|sign ?out|log ?out|log ?in|sign ?in|sign ?up|register|verify|otp|submit|proceed|request|accept|agree|" +
            "slide to|swipe to|बुक|भुगतान|पुष्टि|रद्द|खरीद\\p{L}*|ऑर्डर)(?=$|[^\\p{L}\\p{M}])",
    )

    /** True when any of these words (a button's text, label, id, or the text inside it) is a final button's. */
    fun isFinal(texts: Collection<String?>): Boolean =
        texts.any { it != null && it.isNotBlank() && FINAL_WORDS.containsMatchIn(words(it.substringAfter(":id/"))) }

    /**
     * Final buttons that stay the user's even with a yes (phase 3): signing in or out, codes,
     * deleting, sending, moving money out of a wallet, and agreeing to terms. Dan presses only
     * booking, ordering, paying and cancelling buttons, each after the phone's own yes box.
     */
    private val USER_ONLY_WORDS = Regex(
        "(?iu)(^|[^\\p{L}\\p{M}])(send|donate|add money|recharge|transfer|delete|sign ?out|log ?out|log ?in|sign ?in|" +
            "sign ?up|register|verify|otp|submit|accept|agree)(?=$|[^\\p{L}\\p{M}])",
    )

    fun isUserOnly(texts: Collection<String?>): Boolean =
        texts.any { it != null && it.isNotBlank() && USER_ONLY_WORDS.containsMatchIn(words(it.substringAfter(":id/"))) }

    private val PRICE = Regex("(₹|(?<![A-Za-z])Rs\\.?|(?<![A-Za-z])INR|\\$|€|£)\\s?[0-9][0-9,]*(\\.[0-9]{1,2})?", RegexOption.IGNORE_CASE)

    /** The prices in these texts, as written ("₹62", "Rs 1,180"), spaces dropped, in order, all of them. */
    fun prices(texts: Collection<String?>): List<String> =
        texts.filterNotNull().flatMap { t -> PRICE.findAll(t).map { it.value.replace(" ", "") } }

    /** A button as the yes box named it: every word in it (its own and its children's), its view id and class. */
    data class ButtonId(val words: List<String>, val viewId: String, val role: String)

    /**
     * The yes box's one decision: the first of Yes, No or the timeout wins and the others do
     * nothing, so a late Yes can't tap after the box answered NO_ANSWER (or the other way round).
     */
    class Decision {
        enum class Kind { YES, NO, TIMEOUT }
        private val first = java.util.concurrent.atomic.AtomicReference<Kind?>(null)
        fun take(kind: Kind): Boolean = first.compareAndSet(null, kind)
        val taken: Kind? get() = first.get()
    }

    /** One line of Dan's note for the yes box: plain, short. */
    fun note(s: String): String = s.replace(Regex("[\\p{Cc}\\u2028\\u2029]"), " ").replace(Regex("\\s+"), " ").trim().take(160)

    private val LONG_DIGITS = Regex("[0-9][0-9 -]{10,}[0-9]")

    /** Why Dan may not type [text], or null when he may: short plain words, no card numbers. */
    fun typeRefusal(text: String): String? {
        if (text.isEmpty() || text.length > 200) return "BAD_TEXT"
        if (text.any { it < ' ' || it == '\u2028' || it == '\u2029' }) return "BAD_TEXT"
        if (LONG_DIGITS.findAll(text).any { m -> m.value.count { it.isDigit() } in 12..19 }) return "SECRET_TEXT"
        return null
    }

    private fun elementJson(e: Element, n: Int): String {
        val parts = mutableListOf("\"n\":$n", "\"r\":${quote(e.role)}")
        if (e.text.isNotEmpty()) parts.add("\"t\":${quote(e.text)}")
        if (e.desc.isNotEmpty()) parts.add("\"d\":${quote(e.desc)}")
        if (e.hint.isNotEmpty()) parts.add("\"h\":${quote(e.hint)}")
        if (e.id.isNotEmpty()) parts.add("\"id\":${quote(e.id)}")
        if (e.flags.isNotEmpty()) parts.add("\"f\":[${e.flags.joinToString(",") { quote(it) }}]")
        return "{${parts.joinToString(",")}}"
    }

    /**
     * One step of a short plan (`phone_run`, docs/phone-hands.md "Short plans"): what to do, which
     * element (by its number in the last look, first step only, or by its exact words on the
     * screen), what to type or which way to scroll, and words that must be on the screen after it.
     */
    data class PlanStep(
        val action: String,
        val ref: Int = 0,
        val find: String = "",
        val text: String = "",
        val dir: String = "",
        val expect: String = "",
    )

    /** Most steps in one plan, and the longest find or expect words. */
    const val MAX_PLAN_STEPS = 5
    const val MAX_FIND = 80

    private fun oneLine(s: String, max: Int): Boolean =
        s.isNotEmpty() && s.length <= max && s.none { it < ' ' || it == '\u2028' || it == '\u2029' }

    /**
     * Why this plan may not run, or null: 1 to 5 steps of tap, type, scroll or back; a number
     * only on the first step (numbers end with the first step); tap and type name their element;
     * typing follows [typeRefusal]; a step never names a final button's words.
     */
    fun planRefusal(steps: List<PlanStep>): String? {
        if (steps.isEmpty() || steps.size > MAX_PLAN_STEPS) return "BAD_PLAN"
        for ((i, s) in steps.withIndex()) {
            if (s.action !in setOf("tap", "type", "scroll", "back")) return "BAD_PLAN"
            if (s.ref < 0 || s.ref > MAX_ELEMENTS) return "BAD_PLAN"
            if (s.ref > 0 && i > 0) return "BAD_PLAN"
            if (s.ref > 0 && s.find.isNotEmpty()) return "BAD_PLAN"
            if (s.find.isNotEmpty() && !oneLine(s.find, MAX_FIND)) return "BAD_PLAN"
            if (s.expect.isNotEmpty() && !oneLine(s.expect, MAX_FIND)) return "BAD_PLAN"
            if ((s.action == "tap" || s.action == "type") && s.ref == 0 && s.find.isEmpty()) return "BAD_PLAN"
            if (s.action == "back" && (s.ref > 0 || s.find.isNotEmpty())) return "BAD_PLAN"
            if (s.action == "scroll" && s.dir !in setOf("", "up", "down")) return "BAD_PLAN"
            if (s.action != "scroll" && s.dir.isNotEmpty()) return "BAD_PLAN"
            if (s.action == "type") typeRefusal(s.text)?.let { return it }
            if (s.action != "type" && s.text.isNotEmpty()) return "BAD_PLAN"
            if (s.action == "tap" && isFinal(listOf(s.find))) return "FINAL_BUTTON"
        }
        return null
    }

    private fun norm(s: String): String = s.replace(Regex("\\s+"), " ").trim().lowercase()

    /**
     * The elements whose own words are exactly [find] (case and spacing forgiven, never "contains"):
     * its text, label, hint or view id. Only boxes to type in when [editable]. Their indexes.
     */
    fun findMatches(elements: List<Element>, find: String, editable: Boolean): List<Int> {
        val want = norm(find)
        if (want.isEmpty()) return emptyList()
        return elements.indices.filter { i ->
            val e = elements[i]
            (!editable || "edit" in e.flags) && listOf(e.text, e.desc, e.hint, e.id).any { it.isNotEmpty() && norm(it) == want }
        }
    }

    /** True when [expect] is empty or some element's words hold it (case and spacing forgiven). */
    fun expectMet(elements: List<Element>, expect: String): Boolean {
        val want = norm(expect)
        if (want.isEmpty()) return true
        return elements.any { e -> listOf(e.text, e.desc, e.hint).any { norm(it).contains(want) } }
    }

    /**
     * Whether the app has settled after a step: at least [minMs] since the step, and either no
     * event from it for [quietMs], or [capMs] reached (then it is read as it is).
     */
    fun settled(now: Long, start: Long, lastEvent: Long, minMs: Long = 150, quietMs: Long = 250, capMs: Long = 2500): Boolean {
        if (now - start >= capMs) return true
        if (now - start < minMs) return false
        return now - maxOf(lastEvent, start) >= quietMs
    }

    /** The run's step log as JSON: [{"i":1,"do":"tap","ok":true},{"i":2,"do":"type","error":"NOT_FOUND"}]. */
    fun ranJson(log: List<Triple<Int, String, String?>>): String =
        log.joinToString(",", "[", "]") { (i, action, error) ->
            "{\"i\":$i,\"do\":${quote(action)}," + (if (error == null) "\"ok\":true}" else "\"error\":${quote(error)}}")
        }

    /** Most elements one look sends (the relay shows Dan at most 200). */
    const val MAX_ELEMENTS = 300

    /**
     * A stable fingerprint of the whole screen (Phase A, the snapshot's `base`): a hex hash over
     * every element's role, text, label, hint, id and flags, in order. The same screen hashes the
     * same every time; any change to what is on screen changes it. It carries no screen text itself,
     * so it is safe to send and to log. Used to bind a step to the screen it was planned against
     * (the phone refuses a step whose `base` is not the screen's now) and to show Dan only what
     * changed since his last look.
     */
    fun baseHash(elements: List<Element>): String {
        // FNV-1a 64-bit over a canonical join of each element's fields (no Android calls).
        var h = -0x340d631b7bdddcdbL // 14695981039346656037 (FNV offset basis)
        fun mix(s: String) {
            for (ch in s) { h = h xor ch.code.toLong(); h *= 0x100000001b3L }
            h = h xor 0x1fL; h *= 0x100000001b3L // field separator
        }
        for (e in elements.take(MAX_ELEMENTS)) {
            mix(e.role); mix(e.text); mix(e.desc); mix(e.hint); mix(e.id); mix(e.flags.joinToString("|"))
        }
        return java.lang.Long.toHexString(h)
    }

    /**
     * The two screens hold the same elements (same fingerprint): used to settle on a stable read,
     * so a step acts only when two reads in a row match, never mid-animation or mid-lazy-load.
     */
    fun sameScreen(a: List<Element>, b: List<Element>): Boolean = baseHash(a) == baseHash(b)

    /**
     * Bytes [s] takes once it is itself a JSON string inside the phone.result frame: every
     * quote and backslash is escaped again there, so a 56 KB screen can be a 70 KB frame.
     */
    fun wireBytes(s: String): Int = s.toByteArray(Charsets.UTF_8).size + s.count { it == '"' || it == '\\' }

    /**
     * The screen as the look answer: {"app","pkg"?,"did"?,"elements","more"}, each element numbered
     * ("n", from 1) so Dan can name it in a tap; cut so it still fits [maxBytes] on the wire.
     */
    fun screenJson(app: String, elements: List<Element>, maxBytes: Int = 56 * 1024, pkg: String = "", did: String = "", ran: String = "", base: String = ""): String {
        val head = "{\"app\":${quote(app.take(60))}," + (if (pkg.isEmpty()) "" else "\"pkg\":${quote(pkg.take(120))},") +
            (if (did.isEmpty()) "" else "\"did\":${quote(did)},") + (if (ran.isEmpty()) "" else "\"ran\":$ran,") +
            (if (base.isEmpty()) "" else "\"base\":${quote(base.take(32))},") + "\"elements\":["
        val out = StringBuilder(head)
        var bytes = wireBytes(head) + 40
        var kept = 0
        for ((i, e) in elements.take(MAX_ELEMENTS).withIndex()) {
            val one = elementJson(e, i + 1)
            val size = wireBytes(one) + 1
            if (bytes + size > maxBytes) break
            if (kept > 0) out.append(',')
            out.append(one)
            bytes += size
            kept++
        }
        return out.append("],\"more\":${elements.size - kept}}").toString()
    }
}
