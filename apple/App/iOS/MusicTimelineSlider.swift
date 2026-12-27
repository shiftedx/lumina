import LuminaCore
import SwiftUI
import UIKit

struct MusicTimeline: View {
    let elapsed: Double
    let duration: Double
    let waveform: MusicWaveform?
    var waveformHeight: CGFloat = 52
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
            MusicTimelineSlider(value: preview ?? elapsed, duration: duration, showsWaveform: waveform != nil,
                                onPreview: { preview = $0 }, onSeek: commit,
                                onEditing: { editing in
                if !editing { preview = nil }
                onEditing(editing)
            })
            .frame(height: waveformHeight)
            .background {
                if let waveform {
                    MusicWaveformView(waveform: waveform, progress: duration > 0 ? (preview ?? elapsed) / duration : 0)
                        .frame(height: waveformHeight)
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
                Text("−" + Duration.seconds(max(0, duration - (preview ?? elapsed))).formatted(.time(pattern: .minuteSecond)))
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

/// Keeps native slider accessibility and handles waveform touches separately, with a thumb only during contact.
struct MusicTimelineSlider: UIViewRepresentable {
    let value: Double
    let duration: Double
    let showsWaveform: Bool
    let onPreview: (Double) -> Void
    let onSeek: (Double) -> Void
    let onEditing: (Bool) -> Void

    func makeUIView(context: Context) -> Control {
        let control = Control()
        control.slider.accessibilityLabel = "Track position"
        control.slider.addTarget(context.coordinator, action: #selector(Coordinator.changed(_:)), for: .valueChanged)
        return control
    }

    func updateUIView(_ control: Control, context: Context) {
        context.coordinator.parent = self
        control.slider.minimumTrackTintColor = showsWaveform ? .clear : UIColor(LuminaTheme.brand)
        control.slider.maximumTrackTintColor = showsWaveform ? .clear : UIColor.white.withAlphaComponent(0.2)
        control.onEditing = onEditing
        control.onPreview = onPreview
        control.onSeek = onSeek
        control.slider.maximumValue = Float(max(1, duration))
        if !control.tracksTouch { control.slider.value = Float(value) }
    }

    static func dismantleUIView(_ control: Control, coordinator: Coordinator) {
        let wasTracking = control.tracksTouch
        let finish = control.onEditing
        control.onPreview = nil
        control.onSeek = nil
        control.onEditing = nil
        control.cancelInteraction()
        if wasTracking { DispatchQueue.main.async { finish?(false) } }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    @MainActor final class Coordinator: NSObject {
        var parent: MusicTimelineSlider
        init(_ parent: MusicTimelineSlider) { self.parent = parent }
        // Native keyboard and accessibility adjustments have no touch sequence.
        @objc func changed(_ slider: UISlider) {
            parent.onSeek(Double(slider.value))
        }
    }

    final class Control: UIView {
        let slider = UISlider()
        var onEditing: ((Bool) -> Void)?
        var onPreview: ((Double) -> Void)?
        var onSeek: ((Double) -> Void)?
        private var startY: CGFloat = 0
        private(set) var tracksTouch = false
        private let idleThumb = UIGraphicsImageRenderer(size: CGSize(width: 20, height: 20)).image { _ in }
        private let activeThumb = UIGraphicsImageRenderer(size: CGSize(width: 20, height: 20)).image { context in
            UIColor.white.setFill()
            context.cgContext.fillEllipse(in: CGRect(x: 2, y: 2, width: 16, height: 16))
        }
        override init(frame: CGRect) {
            super.init(frame: frame)
            slider.frame = bounds
            slider.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            addSubview(slider)
            // Claim the initial contact before the phone's enclosing scroll view pans.
            let scrub = UILongPressGestureRecognizer(target: self, action: #selector(scrubTimeline(_:)))
            scrub.minimumPressDuration = 0
            scrub.allowableMovement = .greatestFiniteMagnitude
            addGestureRecognizer(scrub)
            slider.setThumbImage(idleThumb, for: .normal)
            slider.setThumbImage(activeThumb, for: .highlighted)
        }
        required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

        // Keep UISlider's own pan recognizer out of the touch sequence. Otherwise
        // it can emit a seek on every drag update, including a cancelled gesture.
        override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
            super.hitTest(point, with: event) == nil ? nil : self
        }

        @objc private func scrubTimeline(_ gesture: UILongPressGestureRecognizer) {
            let point = gesture.location(in: self)
            switch gesture.state {
            case .began:
                guard slider.isEnabled else { return }
                startY = point.y
                tracksTouch = true
                slider.isHighlighted = true
                onEditing?(true)
            case .changed, .ended:
                guard tracksTouch else { return }
            default:
                cancelInteraction()
                return
            }

            let track = slider.trackRect(forBounds: slider.bounds)
            let fraction = min(1, max(0, (point.x - track.minX) / max(1, track.width)))
            slider.value = Float(fraction) * slider.maximumValue
            if gesture.state == .ended {
                if abs(point.y - startY) <= 88 { onSeek?(Double(slider.value)) }
                cancelInteraction()
            } else {
                onPreview?(Double(slider.value))
            }
        }

        func cancelInteraction() {
            guard tracksTouch else { return }
            tracksTouch = false
            slider.isHighlighted = false
            onEditing?(false)
        }
    }
}

/// Keep a full-height native drag target even when the listening room uses a small knob.
struct MusicVolumeControl: UIViewRepresentable {
    @Binding var value: Float

    static let thumb = UIGraphicsImageRenderer(size: CGSize(width: 10, height: 10)).image { context in
        UIColor.white.setFill()
        context.cgContext.fillEllipse(in: CGRect(x: 0, y: 0, width: 10, height: 10))
    }

    func makeUIView(context: Context) -> UISlider {
        let slider = UISlider()
        slider.setThumbImage(Self.thumb, for: .normal)
        slider.minimumTrackTintColor = .white
        slider.maximumTrackTintColor = .white.withAlphaComponent(0.22)
        slider.addTarget(context.coordinator, action: #selector(Coordinator.change(_:)), for: .valueChanged)
        return slider
    }

    func updateUIView(_ slider: UISlider, context: Context) {
        context.coordinator.value = $value
        if !slider.isTracking { slider.value = value }
    }

    func makeCoordinator() -> Coordinator { Coordinator(value: $value) }

    @MainActor final class Coordinator {
        var value: Binding<Float>
        init(value: Binding<Float>) { self.value = value }
        @objc func change(_ slider: UISlider) { value.wrappedValue = slider.value }
    }
}
