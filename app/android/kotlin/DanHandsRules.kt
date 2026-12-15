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
        clickable: Boolean, editable: Boolean, checkable: Boolean, checked: Boolean, scrollable: Boolean,
        selected: Boolean, enabled: Boolean, password: Boolean,
    ): Element? {
        val flags = mutableListOf<String>()
        if (clickable) flags.add("tap")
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
        val d = if (password) "" else clean(desc, 120)
        val h = if (password) "" else clean(hint, 80)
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

    private fun elementJson(e: Element): String {
        val parts = mutableListOf("\"r\":${quote(e.role)}")
        if (e.text.isNotEmpty()) parts.add("\"t\":${quote(e.text)}")
        if (e.desc.isNotEmpty()) parts.add("\"d\":${quote(e.desc)}")
        if (e.hint.isNotEmpty()) parts.add("\"h\":${quote(e.hint)}")
        if (e.id.isNotEmpty()) parts.add("\"id\":${quote(e.id)}")
        if (e.flags.isNotEmpty()) parts.add("\"f\":[${e.flags.joinToString(",") { quote(it) }}]")
        return "{${parts.joinToString(",")}}"
    }

    /** Most elements one look sends (the relay shows Dan at most 200). */
    const val MAX_ELEMENTS = 300

    /**
     * Bytes [s] takes once it is itself a JSON string inside the phone.result frame: every
     * quote and backslash is escaped again there, so a 56 KB screen can be a 70 KB frame.
     */
    fun wireBytes(s: String): Int = s.toByteArray(Charsets.UTF_8).size + s.count { it == '"' || it == '\\' }

    /** The screen as the look answer: {"app","pkg"?,"elements","more"}, cut so it still fits [maxBytes] on the wire. */
    fun screenJson(app: String, elements: List<Element>, maxBytes: Int = 56 * 1024, pkg: String = ""): String {
        val head = "{\"app\":${quote(app.take(60))}," + (if (pkg.isEmpty()) "" else "\"pkg\":${quote(pkg.take(120))},") + "\"elements\":["
        val out = StringBuilder(head)
        var bytes = wireBytes(head) + 40
        var kept = 0
        for (e in elements.take(MAX_ELEMENTS)) {
            val one = elementJson(e)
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
