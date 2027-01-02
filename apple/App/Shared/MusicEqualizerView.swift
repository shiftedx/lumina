import LuminaCore
import SwiftUI

/// Device-local music EQ controls. The parent owns the setting and decides whether the current
/// output can host an `AVAudioUnitEQ`; unavailable processing is explained without hiding the
/// rest of playback controls.
struct MusicEqualizerView: View {
    @Binding var settings: MusicEqualizer

    let isProcessingAvailable: Bool

    @State private var profileName = ""

    init(settings: Binding<MusicEqualizer>, isProcessingAvailable: Bool = true) {
        _settings = settings
        self.isProcessingAvailable = isProcessingAvailable
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                header
                if !isProcessingAvailable {
                    fallback
                }
                Toggle("Use equalizer", isOn: $settings.isActive)
                    .accessibilityIdentifier("musicEqualizerToggle")
                    .disabled(!isProcessingAvailable)
                profiles
                quickControls
                bandControls
            }
            .padding(.vertical, 8)
        }
        .accessibilityIdentifier("musicEqualizerView")
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Music equalizer")
                .font(.title2.weight(.semibold))
            Text("Shape local headphone playback with ten parametric bands.")
                .font(.callout)
                .foregroundStyle(.secondary)
        }
    }

    private var fallback: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label("Equalizer unavailable", systemImage: "exclamationmark.triangle")
                .font(.headline)
            Text(MusicEqualizer.unavailableMessage)
                .font(.callout)
                .foregroundStyle(.secondary)
        }
        .padding(.vertical, 4)
        .accessibilityIdentifier("musicEqualizerFallback")
    }

    private var profiles: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Headphone profiles")
                .font(.headline)

            if settings.profiles.isEmpty {
                Text("No saved profiles yet.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
            } else {
                Picker("Profile", selection: $settings.selectedProfileID) {
                    Text("Custom")
                        .tag(nil as UUID?)
                    ForEach(settings.profiles) { profile in
                        Text(profile.name)
                            .tag(Optional(profile.id))
                    }
                }
                .onChange(of: settings.selectedProfileID) { _, profileID in
                    guard let profileID else { return }
                    _ = settings.loadProfile(profileID)
                }
                .accessibilityIdentifier("musicEqualizerProfilePicker")
            }

            HStack(alignment: .bottom, spacing: 12) {
                TextField("Profile name", text: $profileName)
                    #if os(iOS)
                    .textFieldStyle(.roundedBorder)
                    .textInputAutocapitalization(.words)
                    #endif
                    .accessibilityIdentifier("musicEqualizerProfileName")
                Button("Save") {
                    guard settings.saveProfile(named: profileName) != nil else { return }
                    profileName = ""
                }
                .disabled(profileName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .accessibilityIdentifier("musicEqualizerSaveProfile")
            }

            if let selectedProfileID = settings.selectedProfileID,
               let selectedProfile = settings.profile(withID: selectedProfileID) {
                Button("Delete \(selectedProfile.name)", role: .destructive) {
                    _ = settings.deleteProfile(selectedProfileID)
                }
                .accessibilityIdentifier("musicEqualizerDeleteProfile")
            }
        }
        .disabled(!isProcessingAvailable)
    }

    private var quickControls: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Quick controls")
                .font(.headline)
            MusicEqualizerSlider(
                title: "Bass",
                value: $settings.bass,
                range: MusicEqualizer.toneRange,
                step: 0.5,
                accessibilityValue: "Bass adjustment"
            )
            MusicEqualizerSlider(
                title: "Presence",
                value: $settings.presence,
                range: MusicEqualizer.toneRange,
                step: 0.5,
                accessibilityValue: "Presence adjustment"
            )
            MusicEqualizerSlider(
                title: "Preamp headroom",
                value: $settings.preamp,
                range: MusicEqualizer.preampRange,
                step: 0.5,
                accessibilityValue: "Negative preamp headroom"
            )
            Text("Preamp headroom is limited to 0 dB or below to leave room for boosted bands.")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .disabled(!isProcessingAvailable)
    }

    private var bandControls: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Parametric bands")
                .font(.headline)
            LazyVStack(alignment: .leading, spacing: 16) {
                ForEach($settings.bands) { $band in
                    MusicEqualizerBandEditor(band: $band)
                }
            }
        }
        .disabled(!isProcessingAvailable)
    }
}

private struct MusicEqualizerBandEditor: View {
    @Binding var band: MusicEqualizer.Band

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Band \(band.id + 1)")
                    .font(.subheadline.weight(.semibold))
                Spacer()
                Text("\(band.frequency.formatted(.number.precision(.fractionLength(0...0)))) Hz")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
            }

            MusicEqualizerSlider(
                title: "Frequency",
                value: $band.frequency,
                range: MusicEqualizer.frequencyRange,
                step: 1,
                accessibilityValue: "Band \(band.id + 1) frequency"
            )
            MusicEqualizerSlider(
                title: "Gain",
                value: $band.gain,
                range: MusicEqualizer.gainRange,
                step: 0.5,
                accessibilityValue: "Band \(band.id + 1) gain"
            )
            MusicEqualizerSlider(
                title: "Q",
                value: $band.q,
                range: MusicEqualizer.qRange,
                step: 0.1,
                accessibilityValue: "Band \(band.id + 1) Q"
            )
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("musicEqualizerBand\(band.id)")
    }
}

private struct MusicEqualizerSlider: View {
    let title: String
    @Binding var value: Double
    let range: ClosedRange<Double>
    let step: Double
    let accessibilityValue: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(title)
                    .font(.caption)
                Spacer()
                Text(formattedValue)
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            #if os(tvOS)
            HStack {
                Button("Decrease " + title) { value = max(range.lowerBound, value - step) }
                    .disabled(value <= range.lowerBound)
                Button("Increase " + title) { value = min(range.upperBound, value + step) }
                    .disabled(value >= range.upperBound)
            }
            #else
            Slider(value: $value, in: range, step: step)
                .accessibilityLabel(title)
                .accessibilityValue("\(formattedValue), \(accessibilityValue)")
            #endif
        }
    }

    private var formattedValue: String {
        value.formatted(.number.precision(.fractionLength(0...1)))
    }
}
