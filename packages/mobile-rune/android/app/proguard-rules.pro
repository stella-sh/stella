# R8 rules for the release build (and `build-android.sh --minify`). Everything not named here is
# shrunk, optimised and renamed; this keeps only what is reached by name from outside the Kotlin
# code: the Rust engine (JNI), V8 (Javet's JNI and its reflection over @V8Function methods) and
# WebView pages (@JavascriptInterface). Manifest components (activities, services, receivers, the
# FileProvider), Firebase, OkHttp, media3 and AndroidX bring their own rules.

# Readable crash reports: Diagnostics and Play's vitals retrace frames through the mapping
# (build/outputs/mapping/release/mapping.txt, also inside the bundle; build-android.sh keeps a copy).
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile
# Javet finds the @V8Function methods by their runtime annotations; generic signatures and inner
# class attributes keep Kotlin's and Javet's reflection whole.
-keepattributes RuntimeVisibleAnnotations,RuntimeVisibleParameterAnnotations,AnnotationDefault,Signature,InnerClasses,EnclosingMethod,Exceptions

# --- Rust engine (engine/src/android.rs) ---
# `Java_com_stella_rune_Engine_native*` symbols: the class and its native methods keep their names.
-keepclasseswithmembernames,includedescriptorclasses class com.stella.rune.Engine {
  native <methods>;
}
# The engine calls back with JNIEnv::call_method by name and signature: event([B)V,
# nativeMessage([B)V, wake()V on the callbacks object (App).
-keep interface com.stella.rune.Engine$Callbacks { *; }
-keepclassmembers class * implements com.stella.rune.Engine$Callbacks {
  public void event(byte[]);
  public void nativeMessage(byte[]);
  public void wake();
}

# --- V8 (Javet) ---
# libjavet's JNI looks up Javet's own classes, methods and fields by name (values, callbacks,
# exceptions, converters, the engine pool); its AAR ships no rules of its own.
-keep class com.caoccao.javet.** { *; }
-keep interface com.caoccao.javet.** { *; }
-keep enum com.caoccao.javet.** { *; }
-dontwarn com.caoccao.javet.**
# `__native`'s functions (JSRuntime.Natives): Javet binds them by reflection over their
# @V8Function annotations and calls them with Method.invoke, so their signatures must stay as written.
-keepclassmembers class * {
  @com.caoccao.javet.annotations.V8Function *;
  @com.caoccao.javet.annotations.V8Property *;
  @com.caoccao.javet.annotations.V8Getter *;
  @com.caoccao.javet.annotations.V8Setter *;
}

# --- WebViews ---
# `window.StellaWebHost.postMessage` (NativeWebViews.Host): the page calls it by name.
-keepclassmembers class * {
  @android.webkit.JavascriptInterface <methods>;
}

# libjingle looks up Java classes, callbacks and enum constants by name.
-keep class org.webrtc.** { *; }
-keep interface org.webrtc.** { *; }
# Chromium JNI generated bindings are bootstrapped by libjingle at library load.
-keep class org.jni_zero.** {
  @org.jni_zero.CalledByNative <methods>;
  @org.jni_zero.CalledByNativeUnchecked <methods>;
  @org.jni_zero.AccessedByNative <fields>;
}
