plugins { kotlin("jvm") version "1.9.25" }
repositories { mavenCentral() }
dependencies { testImplementation(kotlin("test")) }
sourceSets { main { kotlin.srcDir("../kotlin").include("DanAwake.kt", "DanHandsRules.kt") } }
tasks.test { testLogging { events("passed", "failed"); exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL } }
