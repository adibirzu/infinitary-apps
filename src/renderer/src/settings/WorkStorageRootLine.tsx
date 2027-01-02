import * as m from "@shared/i18n/messages.generated";
import { isAbsoluteStorageRoot, normalizeStorageRoot } from "@shared/workStorageRoot";
import { useEffect, useRef, useState } from "react";
import { Button, Input } from "../design";
import { pendingWhile } from "./PressedButton";

/**
 * A work computer's project storage folder on its Devices row
 * (docs/helper/project-storage-folder.md; upstream #2272): shows either
 * the default folder or the configured path, with Change folder opening an
 * inline keyboard-accessible editor in place, reusing the WorkHoursLine layout.
 */
export function WorkStorageRootLine({
  computerId,
  device,
  storageRoot,
  onSave,
}: {
  computerId: string;
  /** The computer's display name for accessible labels. */
  device: string;
  storageRoot: string | undefined;
  /** Saves the folder path, or null for the default folder; rejects with why it was not saved. */
  onSave: (root: string | null) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [returnFocus, setReturnFocus] = useState(false);
  const change = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (editing || !returnFocus) return;
    change.current?.focus();
    setReturnFocus(false);
  }, [editing, returnFocus]);

  if (editing) {
    return (
      <WorkStorageRootEditor
        computerId={computerId}
        device={device}
        storageRoot={storageRoot}
        onSave={onSave}
        onClose={() => {
          setEditing(false);
          setReturnFocus(true);
        }}
      />
    );
  }

  return (
    <div
      className="fm-devices-row-acts fm-devices-work-hours fm-devices-storage-root"
      data-device-storage-root={computerId}
    >
      <span className="fm-devices-summary" data-device-storage-root-line="">
        {storageRoot
          ? (() => {
              const [before, after] = m
                .settingsDevicesStorageRootCustom({ folder: "\0" })
                .split("\0");
              return (
                <>
                  {before}
                  <span className="inf-mono" data-device-storage-root-path="">
                    {storageRoot}
                  </span>
                  {after}
                </>
              );
            })()
          : m.settingsDevicesStorageRootDefault()}
      </span>
      <Button
        variant="secondary"
        size="sm"
        aria-label={m.settingsDevicesStorageRootChangeNamed({ device })}
        ref={change}
        data-device-storage-root-change=""
        onClick={() => setEditing(true)}
      >
        {m.settingsDevicesStorageRootChange()}
      </Button>
    </div>
  );
}

function WorkStorageRootEditor({
  computerId,
  device,
  storageRoot,
  onSave,
  onClose,
}: {
  computerId: string;
  device: string;
  storageRoot: string | undefined;
  onSave: (root: string | null) => Promise<void>;
  onClose: () => void;
}) {
  const [value, setValue] = useState(storageRoot ?? "");
  const [refusal, setRefusal] = useState<string | null>(null);
  const [saving, setSaving] = useState<"save" | "default" | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const send = (next: string | null) => {
    setSaving(next ? "save" : "default");
    setRefusal(null);
    onSave(next).then(onClose, (caught: unknown) => {
      setSaving(null);
      setRefusal(caught instanceof Error ? caught.message : m.settingsSaveFailed());
    });
  };

  return (
    <form
      className="fm-devices-aside fm-devices-work-hours-editor fm-devices-storage-root-editor"
      data-device-storage-root-editor={computerId}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || saving !== null) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      onSubmit={(event) => {
        event.preventDefault();
        const trimmed = value.trim();
        if (!trimmed) {
          send(null);
          return;
        }
        if (!isAbsoluteStorageRoot(trimmed)) {
          setRefusal(m.settingsDevicesStorageRootInvalid());
          inputRef.current?.focus();
          return;
        }
        send(normalizeStorageRoot(trimmed));
      }}
    >
      <div className="fm-devices-question">{m.settingsDevicesStorageRootAsk({ device })}</div>
      <div className="fm-devices-aside-say">{m.settingsDevicesStorageRootSay()}</div>
      <Input
        ref={inputRef}
        type="text"
        value={value}
        placeholder={m.settingsDevicesStorageRootPlaceholder()}
        aria-label={m.settingsDevicesStorageRootAsk({ device })}
        data-device-storage-root-input=""
        disabled={saving !== null}
        onChange={(event) => {
          setRefusal(null);
          setValue(event.target.value);
        }}
      />
      <div className="fm-devices-aside-actions">
        <Button
          type="submit"
          variant="primary"
          size="sm"
          data-device-storage-root-save=""
          {...pendingWhile(saving === "save")}
          disabled={saving !== null}
        >
          {m.settingsDevicesStorageRootSave()}
        </Button>
        {storageRoot && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-device-storage-root-default=""
            {...pendingWhile(saving === "default")}
            disabled={saving !== null}
            onClick={() => send(null)}
          >
            {m.settingsDevicesStorageRootUseDefault()}
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-device-storage-root-cancel=""
          disabled={saving !== null}
          onClick={onClose}
        >
          {m.settingsDevicesCancel()}
        </Button>
      </div>
      {refusal && (
        <div
          className="fm-devices-aside-say"
          data-tone="warn"
          role="alert"
          data-device-storage-root-refusal=""
        >
          {refusal}
        </div>
      )}
    </form>
  );
}
