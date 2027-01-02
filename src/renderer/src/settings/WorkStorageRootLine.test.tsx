import * as m from "@shared/i18n/messages.generated";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { WorkStorageRootLine } from "./WorkStorageRootLine";

describe("WorkStorageRootLine", () => {
  it("renders default state with Change folder button and accessible device label", () => {
    const html = renderToStaticMarkup(
      <WorkStorageRootLine
        computerId="mini-1"
        device="Mac mini"
        storageRoot={undefined}
        onSave={async () => {}}
      />,
    );
    expect(html).toContain(m.settingsDevicesStorageRootDefault());
    expect(html).toContain(m.settingsDevicesStorageRootChange());
    expect(html).toContain(m.settingsDevicesStorageRootChangeNamed({ device: "Mac mini" }));
    expect(html).toContain('data-device-storage-root="mini-1"');
    expect(html).toContain("fm-devices-work-hours");
  });

  it("renders configured external folder path in monospace", () => {
    const html = renderToStaticMarkup(
      <WorkStorageRootLine
        computerId="mini-1"
        device="Mac mini"
        storageRoot="/Volumes/ExternalNVME/infinitary"
        onSave={async () => {}}
      />,
    );
    expect(html).toContain('class="inf-mono"');
    expect(html).toContain("/Volumes/ExternalNVME/infinitary");
    expect(html).toContain(m.settingsDevicesStorageRootChange());
  });
});
