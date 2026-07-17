import SwiftUI

@main
struct DemoApp: App {
    var body: some Scene {
        WindowGroup { ContentView() }
    }
}

struct ContentView: View {
    @State private var status = "Ready"
    @State private var loading = false
    @State private var now = Date()

    private let clock = Timer.publish(every: 1, on: .main, in: .common).autoconnect()

    var body: some View {
        VStack(spacing: 24) {
            Text(now, style: .time)
                .accessibilityIdentifier("clock")

            Button("Load Data") {
                loading = true
                status = "Loading…"
                DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                    loading = false
                    status = "Welcome back, Tyler"
                }
            }
            .accessibilityIdentifier("loadButton")
            .disabled(loading)

            if loading {
                ProgressView().accessibilityIdentifier("spinner")
            }

            Text(status)
                .accessibilityIdentifier("statusLabel")
        }
        .padding()
        .onReceive(clock) { now = $0 }
    }
}
