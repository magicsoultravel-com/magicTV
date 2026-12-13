# Keep the JavascriptInterface surface (called from JS by name).
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes JavascriptInterface
-keepattributes RuntimeVisibleAnnotations
