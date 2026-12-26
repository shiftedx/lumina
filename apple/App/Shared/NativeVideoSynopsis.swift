import SwiftUI
import LuminaCore

struct NativeVideoSynopsis: View {
    let overview: MediaOverview
    var alwaysExpanded = false

    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    #endif
    @State private var synopsisOverride: Bool?
    @State private var showsSource = false
    @ScaledMetric(relativeTo: .body) private var paragraphSpacing = 12.0

    private var defaultsToExpanded: Bool {
        #if os(tvOS)
        true
        #else
        horizontalSizeClass == .regular && !dynamicTypeSize.isAccessibilitySize
        #endif
    }

    private var synopsisExpanded: Binding<Bool> {
        Binding(get: { synopsisOverride ?? defaultsToExpanded },
                set: { synopsisOverride = $0 })
    }

    var body: some View {
        if !overview.isEmpty {
            VStack(alignment: .leading, spacing: paragraphSpacing) {
                if !overview.synopsis.isEmpty {
                    if alwaysExpanded {
                        Text("Synopsis")
                            .font(.headline)
                            .accessibilityAddTraits(.isHeader)
                        synopsis
                    } else {
                        disclosure("Synopsis", identifier: "videoSynopsisToggle", isExpanded: synopsisExpanded) {
                            synopsis
                        }
                    }
                }
                if overview.source != nil || !overview.notes.isEmpty {
                    disclosure("Source details", identifier: "videoSynopsisSourceToggle", isExpanded: $showsSource) {
                        VStack(alignment: .leading, spacing: paragraphSpacing) {
                            if let source = overview.source {
                                Text("Source: \(source)")
                                    .font(.callout)
                                    .accessibilityIdentifier("mediaAboutSource")
                            }
                            ForEach(overview.notes) { note in
                                HStack(alignment: .firstTextBaseline, spacing: 8) {
                                    Text("•").accessibilityHidden(true)
                                    Text(note.text)
                                }
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.top, paragraphSpacing)
                    }
                }
            }
            .font(.body)
            .frame(maxWidth: 1_060, alignment: .leading)
        }
    }

    private var synopsis: some View {
        VStack(alignment: .leading, spacing: paragraphSpacing) {
            ForEach(overview.synopsis) { paragraph in
                Text(paragraph.text)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, alwaysExpanded ? 0 : paragraphSpacing)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("videoSynopsisText")
    }

    @ViewBuilder
    private func disclosure<Content: View>(_ title: LocalizedStringKey, identifier: String,
                                           isExpanded: Binding<Bool>, @ViewBuilder content: @escaping () -> Content) -> some View {
        #if os(tvOS)
        VStack(alignment: .leading, spacing: 0) {
            Button {
                isExpanded.wrappedValue.toggle()
            } label: {
                Label(title, systemImage: isExpanded.wrappedValue ? "chevron.down" : "chevron.right")
                    .font(.headline)
            }
            .buttonStyle(LuminaUnderlineTabStyle())
            .accessibilityValue(isExpanded.wrappedValue ? "Expanded" : "Collapsed")
            .accessibilityIdentifier(identifier)
            if isExpanded.wrappedValue { content() }
        }
        #else
        DisclosureGroup(isExpanded: isExpanded) {
            content()
        } label: {
            Text(title)
                .font(.headline)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(.rect)
                .accessibilityIdentifier(identifier)
        }
        #endif
    }
}
