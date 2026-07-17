import SwiftUI

@main
struct DemoApp: App {
    var body: some Scene {
        WindowGroup { ContentView() }
    }
}

func logStatus(_ value: String) {
    // Independent ground-truth channel for the benchmark harness.
    let url = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("status.txt")
    try? value.write(to: url, atomically: true, encoding: .utf8)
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
                logStatus("Loading")
                DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                    loading = false
                    status = "Welcome back, Tyler"
                    logStatus("Welcome back, Tyler")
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
