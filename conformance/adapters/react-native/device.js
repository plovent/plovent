/*
 * A stand-in for React Native, so that a React Native client runs in Node
 * behind the compliance harness: what posthog-react-native and
 * @plovent/react-native read of it to send events, as an iPhone in the
 * foreground answers, and nothing that draws.
 *
 * Part of Plovent (Apache-2.0). adapter.js resolves `react-native` here for
 * posthog-react-native, and gives the same objects to @plovent/react-native
 * as its host (createPloventWith in packages/react-native/src/client.ts), so
 * both clients see one device.
 *
 * posthog-react-native imports views and modules for its surveys, replay and
 * error boundary; none of them run here, so each is a component that renders
 * nothing or an empty module.
 */

const listeners = new Set()

const Platform = {
    OS: 'ios',
    Version: '26.2',
    isPad: false,
    isTV: false,
    constants: {
        systemName: 'iOS',
        osVersion: '26.2',
        interfaceIdiom: 'phone',
        isTesting: false,
        reactNativeVersion: { major: 0, minor: 88, patch: 2 },
    },
    select: (choices) => ('ios' in choices ? choices.ios : 'native' in choices ? choices.native : choices.default),
}

const AppState = {
    currentState: 'active',
    addEventListener(_type, listener) {
        listeners.add(listener)
        return { remove: () => listeners.delete(listener) }
    },
}

const WINDOW = Object.freeze({ width: 402, height: 874, scale: 3, fontScale: 1 })
const Dimensions = {
    get: () => WINDOW,
    addEventListener: () => ({ remove() {} }),
}

const Linking = {
    getInitialURL: async () => null,
    addEventListener: () => ({ remove() {} }),
}

const subscription = () => ({ remove() {} })
const nothing = () => null

module.exports = {
    Platform,
    AppState,
    Dimensions,
    Linking,
    NativeModules: {},
    TurboModuleRegistry: { get: () => null },
    UIManager: {},
    Keyboard: { addListener: subscription, dismiss() {} },
    StyleSheet: { create: (styles) => styles, flatten: (style) => style, hairlineWidth: 1 },
    useWindowDimensions: () => WINDOW,
    View: nothing,
    Text: nothing,
    TextInput: nothing,
    ScrollView: nothing,
    Pressable: nothing,
    TouchableOpacity: nothing,
    Modal: nothing,
    KeyboardAvoidingView: nothing,
}
