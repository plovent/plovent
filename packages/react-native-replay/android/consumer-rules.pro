# Ported from posthog-android 4.4.0 (MIT, (c) PostHog Inc.), posthog-android/consumer-rules.pro: the rules
# its session replay needs. Changed for Plovent: React Native's and react-native-svg's views kept by name,
# as the capture finds them by it.

# Session replay finds these by name to mask them.
-keepnames class com.facebook.react.views.text.PreparedLayoutTextView
-keepnames class com.horcrux.svg.SvgView
-keepnames class com.horcrux.svg.TextView
-keepnames class com.horcrux.svg.TSpanView
-keepnames class com.horcrux.svg.TextPathView

# used in reflection to check if compose is available at runtime
-keepnames class androidx.compose.ui.platform.AndroidComposeView

# Match native interop targets to the Compose layout that actually won the hit test.
-keep class androidx.compose.ui.viewinterop.AndroidViewHolder {
    public androidx.compose.ui.node.LayoutNode getLayoutNode();
}

# Read in reflection: added in Compose 1.4, after the version the SDK compiles against.
-keepclassmembers class androidx.compose.ui.text.TextStyle {
    public androidx.compose.ui.graphics.drawscope.DrawStyle getDrawStyle();
}
-keepclassmembers class androidx.compose.ui.text.SpanStyle {
    public androidx.compose.ui.graphics.drawscope.DrawStyle getDrawStyle();
}

# Read in reflection: text semantics hidden by clearAndSetSemantics, newer than the version the SDK compiles against.
-keepclassmembers class * extends androidx.compose.ui.node.NodeCoordinator {
    public androidx.compose.ui.Modifier$Node getTail();
}
-keepclassmembers class * implements androidx.compose.ui.node.SemanticsModifierNode {
    public void applySemantics(androidx.compose.ui.semantics.SemanticsPropertyReceiver);
}
-keepnames class androidx.compose.ui.node.DelegatingNode
-keepnames class androidx.compose.ui.node.NodeCoordinator

# Session replay walks the Compose layout tree to mask images that have no semantics. The wildcards
# match the Kotlin module name, which changes between Compose versions.
-keepclassmembers class androidx.compose.ui.node.LayoutNode {
    java.util.List getChildren$*();
    java.util.List getChildrenInfo();
    *** getNodes$*();
    *** getLayoutDirection();
    *** getDensity();
}
-keepclassmembers class androidx.compose.ui.node.NodeChain {
    *** getHead$*();
}
-keepnames class androidx.compose.ui.Modifier$Node
# Session replay calls draw() with a Proxy ContentDrawScope. Pin the interface so R8 can't merge it
# into its only compiled implementation or bind drawContent() to it, which would fail the call.
-keepnames interface androidx.compose.ui.node.DrawModifierNode
-keepclassmembers interface androidx.compose.ui.node.DrawModifierNode {
    void draw(androidx.compose.ui.graphics.drawscope.ContentDrawScope);
}
-keep,allowobfuscation interface androidx.compose.ui.graphics.drawscope.ContentDrawScope {
    void drawContent();
}
# A delegate's drawing can't be recorded, so session replay looks for this class by name.
-keepnames class androidx.compose.ui.node.DelegatingNode
# Session replay looks for drawBehind by name, the only draw it replays.
-keepnames class androidx.compose.ui.draw.DrawBackgroundModifier
# Session replay reads this node's element to skip old-style modifiers that don't draw.
-keepnames class androidx.compose.ui.node.BackwardsCompatNode
-keepclassmembers class androidx.compose.ui.node.BackwardsCompatNode {
    public androidx.compose.ui.Modifier$Element getElement();
}
-keepnames class androidx.compose.ui.graphics.painter.BrushPainter
-keepclassmembers class androidx.compose.ui.Modifier$Node {
    *** getChild$*();
}
