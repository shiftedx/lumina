import LuminaCore
import SwiftUI
import UIKit

struct MusicTimeline: View {
    let elapsed: Double
    let duration: Double
    let waveform: MusicWaveform?
    let onEditing: (Bool) -> Void
    let seek: (Double) -> Void
    @State private var preview: Double?

    #if LUMINA_UI_TESTING
    @State private var seekCount = 0
    #endif

    private func commit(_ seconds: Double) {
        #if LUMINA_UI_TESTING
        seekCount += 1
        #endif
        seek(seconds)
    }

    var body: some View {
        VStack(spacing: 8) {
            MusicTimelineSlider(value: Binding(
                get: { preview ?? elapsed },
                set: { seconds in
                    if preview != nil { preview = seconds }
                    else { commit(seconds) } // A discrete accessibility or keyboard adjustment.
                }
            ), duration: duration, showsWaveform: waveform != nil, onEditing: { editing in
                if editing {
                    preview = elapsed
                } else if let target = preview {
                    preview = nil
                    commit(target)
                }
                onEditing(editing)
            }, onCancel: {
                preview = nil
                onEditing(false)
            })
            .frame(height: 44)
            .background {
                if let waveform {
                    MusicWaveformView(waveform: waveform, progress: duration > 0 ? (preview ?? elapsed) / duration : 0)
                        .frame(height: 32)
                        .accessibilityHidden(true)
                        .allowsHitTesting(false)
                }
            }
            .accessibilityLabel("Track position")
            .accessibilityHint("Drag away vertically and release to cancel.")
            .accessibilityValue(Duration.seconds(preview ?? elapsed).formatted(.time(pattern: .minuteSecond)))
            HStack {
                Text(Duration.seconds(preview ?? elapsed).formatted(.time(pattern: .minuteSecond)))
                Spacer()
                Text(Duration.seconds(duration).formatted(.time(pattern: .minuteSecond)))
            }
            .font(.caption.monospacedDigit()).foregroundStyle(.white.opacity(0.8))
        }
        #if LUMINA_UI_TESTING
        .overlay {
            Color.clear.frame(width: 1, height: 1)
                .allowsHitTesting(false)
                .accessibilityElement()
                .accessibilityLabel("Timeline seeks")
                .accessibilityIdentifier("audioTimelineSeeks")
                .accessibilityValue(String(seekCount))
        }
        #endif
    }
}

/// Keeps native slider accessibility and touch tracking, with a thumb only during contact.
struct MusicTimelineSlider: UIViewRepresentable {
    @Binding var value: Double
    let duration: Double
    let showsWaveform: Bool
    let onEditing: (Bool) -> Void
    var onCancel: (() -> Void)? = nil

    func makeUIView(context: Context) -> Control {
        let control = Control()
        control.accessibilityLabel = "Track position"
        control.addTarget(context.coordinator, action: #selector(Coordinator.changed(_:)), for: .valueChanged)
        return control
    }

    func updateUIView(_ control: Control, context: Context) {
        context.coordinator.parent = self
        control.minimumTrackTintColor = showsWaveform ? .clear : UIColor(LuminaTheme.brand)
        control.maximumTrackTintColor = showsWaveform ? .clear : UIColor.white.withAlphaComponent(0.2)
        control.onEditing = onEditing
        control.onCancel = onCancel
        control.maximumValue = Float(max(1, duration))
        if !control.isTracking { control.value = Float(value) }
    }

    static func dismantleUIView(_ control: Control, coordinator: Coordinator) {
        let wasTracking = control.isTracking
        let finish = control.onCancel
        control.onCancel = nil
        control.onEditing = nil
        control.cancelTracking(with: nil)
        if wasTracking { DispatchQueue.main.async { finish?() } }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject {
        var parent: MusicTimelineSlider
        init(_ parent: MusicTimelineSlider) { self.parent = parent }
        @objc func changed(_ control: UISlider) { parent.value = Double(control.value) }
    }

    final class Control: UISlider {
        var onEditing: ((Bool) -> Void)?
        var onCancel: (() -> Void)?
        private let idleThumb = UIGraphicsImageRenderer(size: CGSize(width: 20, height: 20)).image { _ in }
        private let activeThumb = UIGraphicsImageRenderer(size: CGSize(width: 20, height: 20)).image { context in
            UIColor.white.setFill()
            context.cgContext.fillEllipse(in: CGRect(x: 2, y: 2, width: 16, height: 16))
        }
        override init(frame: CGRect) {
            super.init(frame: frame)
            setThumbImage(idleThumb, for: .normal)
            setThumbImage(activeThumb, for: .highlighted)
        }
        required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
        override func beginTracking(_ touch: UITouch, with event: UIEvent?) -> Bool {
            // Start anywhere along the bar, with the same track geometry at rest and in contact.
            let track = trackRect(forBounds: bounds)
            let fraction = min(1, max(0, (touch.location(in: self).x - track.minX) / max(1, track.width)))
            let previous = value
            onEditing?(true)
            value = minimumValue + Float(fraction) * (maximumValue - minimumValue)
            let began = super.beginTracking(touch, with: event)
            if began { sendActions(for: .valueChanged) }
            else { value = previous; onCancel?() }
            return began
        }
        override func endTracking(_ touch: UITouch?, with event: UIEvent?) {
            super.endTracking(touch, with: event)
            guard let touch, abs(touch.location(in: self).y - bounds.midY) <= bounds.height * 2 else {
                onCancel?()
                return
            }
            onEditing?(false)
        }
        override func cancelTracking(with event: UIEvent?) {
            super.cancelTracking(with: event)
            onCancel?()
        }
    }
}
