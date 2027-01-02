"""Regression checks for the opt-in Siri and CarPlay release configuration."""

import pathlib
import plistlib
import re
import unittest


APPLE = pathlib.Path(__file__).resolve().parents[1]
PROJECT = APPLE / "project.yml"
DEFAULT_INFO = APPLE / "Config/iOS-Info.plist"
CARPLAY_INFO = APPLE / "Config/iOS-CarPlay-Info.plist"
CARPLAY_ENTITLEMENTS = APPLE / "Config/Lumina-iOS-CarPlay.entitlements"
SHORTCUTS = APPLE / "App/iOS/LuminaAppShortcuts.swift"


class SiriCarPlayConfigurationTests(unittest.TestCase):
    def test_carplay_entitlement_is_only_attached_to_opt_in_configs(self):
        project = PROJECT.read_text()

        self.assertIn("defaultConfig: Debug", project)
        self.assertIn("CarPlayDebug: debug", project)
        self.assertIn("CarPlayRelease: release", project)
        self.assertIn("CODE_SIGN_ENTITLEMENTS: Config/Lumina-iOS-CarPlay.entitlements", project)
        self.assertIn("INFOPLIST_FILE: Config/iOS-CarPlay-Info.plist", project)
        self.assertIn("SWIFT_ACTIVE_COMPILATION_CONDITIONS: '$(inherited) LUMINA_CARPLAY'", project)

        default_target = project.split("  Lumina-tvOS:", 1)[0]
        self.assertNotIn("CODE_SIGN_ENTITLEMENTS", default_target.split("      configs:", 1)[0])
        self.assertNotIn("LUMINA_CARPLAY", default_target.split("      configs:", 1)[0])

        entitlements = plistlib.loads(CARPLAY_ENTITLEMENTS.read_bytes())
        self.assertTrue(entitlements["com.apple.developer.carplay-audio"])

    def test_carplay_scene_registration_is_absent_from_default_info(self):
        default_info = plistlib.loads(DEFAULT_INFO.read_bytes())
        carplay_info = plistlib.loads(CARPLAY_INFO.read_bytes())

        self.assertNotIn("UIApplicationSceneManifest", default_info)
        manifest = carplay_info["UIApplicationSceneManifest"]
        self.assertTrue(manifest["UIApplicationSupportsMultipleScenes"])
        configurations = manifest["UISceneConfigurations"]
        application_role = configurations["CPTemplateApplicationSceneSessionRoleApplication"]
        self.assertEqual(application_role[0]["UISceneClassName"], "CPTemplateApplicationScene")
        self.assertEqual(
            application_role[0]["UISceneDelegateClassName"],
            "$(PRODUCT_MODULE_NAME).LuminaCarPlaySceneDelegate",
        )

    def test_shortcuts_are_music_only_and_require_the_existing_device_session(self):
        source = SHORTCUTS.read_text()

        self.assertIn("struct BrowseLuminaMusicIntent: AppIntent", source)
        self.assertIn("struct PlayLuminaMusicIntent: AudioPlaybackIntent", source)
        self.assertIn("struct LuminaAppShortcuts: AppShortcutsProvider", source)
        self.assertIn(".requiresLocalDeviceAuthentication", source)
        self.assertNotRegex(source, re.compile(r"\b(?:SignOut|Connect|Pair|Enroll)(?:Lumina)?Intent\b"))


if __name__ == "__main__":
    unittest.main()
