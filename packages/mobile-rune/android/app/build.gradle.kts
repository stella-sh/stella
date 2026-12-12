// The Android shell of Stella on Rune. The engine (`libstella_mobile_engine.so`, Rust) and the
// JS bundle (`app.js`, fonts, assets) come from scripts/build-android.sh, which writes them
// under packages/mobile-rune/build/android/ and then runs this build.
import com.android.build.api.variant.ResValue
import groovy.json.JsonSlurper
import java.security.MessageDigest
import java.util.HexFormat

plugins {
  id("com.android.application")
}

val generated = rootProject.file("../build/android")

// Release identity and signing come from outside the repo (scripts/build-android.sh --release sets
// them): Gradle properties `-Pstella.…` or the matching `STELLA_…` environment variables.
fun setting(property: String, env: String): String? =
  (providers.gradleProperty(property).orNull ?: providers.environmentVariable(env).orNull)?.trim()?.ifEmpty { null }

/** Play's listing (the React Native app's): an update must keep its application ID and upload key. */
val storeApplicationId = "com.fromyou.stella"
/** Development builds install beside the store app. */
val devApplicationId = "com.stella.rune.dev"
/** The highest version code the listing has had (the React Native app's last Android build). */
val lastStoreVersionCode = 30
val releaseVersionCode = setting("stella.versionCode", "STELLA_VERSION_CODE")?.toIntOrNull()
val releaseVersionName = setting("stella.versionName", "STELLA_VERSION_NAME")
val uploadStoreFile = setting("stella.upload.storeFile", "STELLA_UPLOAD_STORE_FILE")
val uploadStorePassword = setting("stella.upload.storePassword", "STELLA_UPLOAD_STORE_PASSWORD")
val uploadKeyAlias = setting("stella.upload.keyAlias", "STELLA_UPLOAD_KEY_ALIAS")
val uploadKeyPassword = setting("stella.upload.keyPassword", "STELLA_UPLOAD_KEY_PASSWORD") ?: uploadStorePassword
/** `-Pstella.minifyDebug=true` (build-android.sh --minify): R8 on the development build too. */
val minifyDebug = setting("stella.minifyDebug", "STELLA_MINIFY_DEBUG") == "true"
val releaseProblems = buildList {
  if (uploadStoreFile == null || uploadStorePassword == null || uploadKeyAlias == null) add("no upload key: set STELLA_UPLOAD_STORE_FILE, STELLA_UPLOAD_STORE_PASSWORD and STELLA_UPLOAD_KEY_ALIAS (and STELLA_UPLOAD_KEY_PASSWORD when it differs)")
  else if (!File(uploadStoreFile).isFile) add("the upload keystore $uploadStoreFile isn't there")
  if (releaseVersionCode == null) add("no version code: set STELLA_VERSION_CODE")
  else if (releaseVersionCode <= lastStoreVersionCode || releaseVersionCode > 2_100_000_000) add("version code $releaseVersionCode must be above $lastStoreVersionCode (the listing's last) and at most 2100000000")
  if (releaseVersionName == null) add("no version name: set STELLA_VERSION_NAME")
}

// Firebase's client config for push (FCM), kept outside the repo: STELLA_ANDROID_GOOGLE_SERVICES,
// else ~/.config/stella-mobile/google-services.json. Its client for the build's application id
// becomes the string resources FirebaseApp starts from (what the google-services plugin would
// generate). Without the file, or without a client for that id, the app builds without push.
val googleServices: File = providers.environmentVariable("STELLA_ANDROID_GOOGLE_SERVICES").orNull?.takeIf { it.isNotBlank() }?.let(::File)
  ?: File(System.getProperty("user.home"), ".config/stella-mobile/google-services.json")
val googleServicesJson: String? = providers.fileContents(objects.fileProperty().fileValue(googleServices)).asText.orNull

@Suppress("UNCHECKED_CAST")
fun firebaseValues(applicationId: String): Map<String, String>? {
  val json = JsonSlurper().parseText(googleServicesJson ?: return null) as Map<String, Any?>
  val project = json["project_info"] as Map<String, Any?>
  val client = (json["client"] as List<Map<String, Any?>>).firstOrNull {
    ((it["client_info"] as Map<String, Any?>)["android_client_info"] as Map<String, Any?>)["package_name"] == applicationId
  } ?: return null
  val key = (client["api_key"] as List<Map<String, Any?>>).first()["current_key"] as String
  return mapOf(
    "google_app_id" to (client["client_info"] as Map<String, Any?>)["mobilesdk_app_id"] as String,
    "gcm_defaultSenderId" to project["project_number"] as String,
    "google_api_key" to key,
    "google_crash_reporting_api_key" to key,
    "project_id" to project["project_id"] as String,
    "google_storage_bucket" to (project["storage_bucket"] as String? ?: ""),
  )
}

android {
  namespace = "com.stella.rune"
  compileSdk = 37
  ndkVersion = "29.0.14206865"

  defaultConfig {
    applicationId = storeApplicationId
    minSdk = 30
    targetSdk = 36
    versionCode = releaseVersionCode ?: 1
    versionName = releaseVersionName ?: "0.1.0"
    ndk { abiFilters += listOf("arm64-v8a", "x86_64") }
  }

  signingConfigs {
    if (releaseProblems.isEmpty()) {
      create("upload") {
        storeFile = File(uploadStoreFile!!)
        storePassword = uploadStorePassword
        keyAlias = uploadKeyAlias
        keyPassword = uploadKeyPassword
      }
    }
  }

  buildTypes {
    debug {
      isDebuggable = true
      buildConfigField("boolean", "STELLA_DEV", "true")
      // `build-android.sh --minify`: the development app through R8 with the release rules, to
      // prove a change to what JNI, V8 or a WebView reaches by name before a release does. Not
      // debuggable, since R8 neither renames nor optimises a debuggable build (so no run-as:
      // drive it with stella-rune://debug/… links and read logcat).
      if (minifyDebug) {
        isDebuggable = false
        isMinifyEnabled = true
        proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
      }
    }
    release {
      // R8 shrinks, optimises and renames the app's and its libraries' code, and the resource
      // shrinker drops what nothing uses. proguard-rules.pro keeps what the engine (JNI), V8 and
      // WebView pages reach by name. The mapping rides in the bundle for Play's stack traces;
      // build-android.sh keeps a copy beside the AAB.
      isMinifyEnabled = true
      isShrinkResources = true
      proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
      // Never the debug key: Play refuses an update signed with anything but the upload key.
      signingConfig = signingConfigs.findByName("upload")
      buildConfigField("boolean", "STELLA_DEV", "false")
    }
  }

  buildFeatures {
    buildConfig = true
    resValues = true
  }

  sourceSets {
    getByName("main") {
      jniLibs.srcDir(File(generated, "jniLibs"))
      assets.srcDir(File(generated, "assets"))
    }
  }

  packaging {
    jniLibs {
      useLegacyPackaging = false
      // Javet ships armeabi-v7a and x86 too; the app is 64-bit only.
      excludes += listOf("lib/armeabi-v7a/**", "lib/x86/**")
    }
  }

  androidResources {
    // app.js and fonts are read as files; keep them stored, not compressed, in the APK.
    noCompress += listOf("js", "ttf", "otf", "dat")
  }

  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }
}

// A release (APK or bundle) stops before anything is built when its identity or key is missing,
// rather than producing something Play would refuse.
val checkRelease = tasks.register("checkReleaseConfig") {
  val problems = releaseProblems
  doLast { if (problems.isNotEmpty()) throw GradleException("Release build not configured:\n  " + problems.joinToString("\n  ")) }
}
tasks.matching { it.name == "preReleaseBuild" }.configureEach { dependsOn(checkRelease) }

// The SDK AAR includes the JNI library on both supported ABIs (16 KiB pages).
val rtcArtifact = "io.github.webrtc-sdk:android:150.7871.10@aar"
val rtcArchive = configurations.detachedConfiguration(dependencies.create(rtcArtifact))
val verifyRtc by tasks.registering {
  inputs.files(rtcArchive)
  doLast {
    val digest = MessageDigest.getInstance("SHA-256").digest(inputs.files.singleFile.readBytes())
    check(HexFormat.of().formatHex(digest) == "a7fce0bd117e52e7dcf5f89a8a706ff4b7c03fb54f496fb404a03f87b215e343") {
      "Unexpected WebRTC AAR"
    }
  }
}
tasks.named("preBuild") { dependsOn(verifyRtc) }

dependencies {
  implementation(rtcArtifact)
  // V8 (with Intl) for the JS thread: JIT, ES2024+, the engine Chrome runs.
  implementation("com.caoccao.javet:javet-v8-android-i18n:6.0.4")
  implementation("com.squareup.okhttp3:okhttp:5.5.1")
  // The photo picker and result contracts (ComponentActivity), Custom Tabs, FileProvider.
  implementation("androidx.activity:activity:1.13.0")
  implementation("androidx.browser:browser:1.10.0")
  implementation("androidx.core:core:1.19.1")
  // ExploreByTouchHelper: TalkBack's virtual views inside RuneView (Accessibility.kt).
  implementation("androidx.customview:customview:1.2.0")
  // A picked photo's EXIF orientation (PickedImages.upright).
  implementation("androidx.exifinterface:exifinterface:1.4.2")
  // Live voice's page bridge (VoicePeer.kt): a message listener and start script scoped to its origin.
  implementation("androidx.webkit:webkit:1.14.0")
  // Scanning a computer's pairing QR code: Google's code scanner (Play services' own camera UI).
  implementation("com.google.android.gms:play-services-code-scanner:16.1.0")
  // Play services brings Fragment 1.0.0, which predates result launchers and can deliver a picker's
  // result to the wrong request code; this lifts it to one that routes them.
  implementation("androidx.fragment:fragment:1.9.1")
  // Push: FCM delivers the backend's notifications (sent through Expo's push service).
  implementation("com.google.firebase:firebase-messaging:26.0.2")
  // Every <audio> element's player (Playback.kt): ExoPlayer, and the media session + foreground
  // service that keep it playing in the background with the system's media controls.
  implementation("androidx.media3:media3-exoplayer:1.11.1")
  implementation("androidx.media3:media3-session:1.11.1")
  // ML-DSA-65 for the OTA pointer's hybrid signature (Ota.kt): Android's own crypto has no ML-DSA.
  // Only the low-level signer is used, so R8 keeps a few classes of it.
  implementation("org.bouncycastle:bcprov-jdk18on:1.87")
}

androidComponents {
  onVariants(selector().withBuildType("debug")) { it.applicationId.set(devApplicationId) }
  // After the ID above: each variant's Firebase client is the one for its own application ID.
  onVariants { variant ->
    val id = variant.applicationId.get()
    val values = firebaseValues(id)
    if (values == null) {
      logger.warn("push: no Firebase client for $id in $googleServices; building without FCM")
    } else {
      for ((name, value) in values) variant.resValues.put(variant.makeResValueKey("string", name), ResValue(value, null))
    }
  }
}
