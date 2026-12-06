import React, {createContext, useContext, useLayoutEffect, useRef, useSyncExternalStore} from "react";
import {createPortal} from "react-dom";
import type {ContentEntry} from "./content-quick-open.tsx";
import type {DocumentResultReference} from "../session-results.ts";
import type {DocumentTools} from "./workbench.tsx";

export type PreviewView = {id: string; container: HTMLDivElement};
export type WorkPreview = {
  entry: ContentEntry;
  text: string;
  format: string;
  pinned: boolean;
  reference?: DocumentResultReference;
  view?: PreviewView;
  restore?: {error?: string};
};
export type PanePreview =
  | {kind: "work"; owner: string; preview: WorkPreview; position?: number; tools?: DocumentTools; dirty: boolean}
  | {kind: "bot"; owner: string; path: string; view: PreviewView; flush?: () => Promise<void>};
export type PanePreviewTransfer = {
  ids(): string[];
  move(id: string, target: PanePreviewTransfer): void;
  receive(tab: PanePreview): void;
};

export function createPreviewView(): PreviewView {
  const container = document.createElement("div");
  container.style.display = "contents";
  return {id: crypto.randomUUID(), container};
}

export function createPreviewHost() {
  const listeners = new Set<() => void>();
  const entries = new Map<PreviewView, React.ReactPortal>();
  let snapshot: React.ReactPortal[] = [];
  const publish = () => {
    snapshot = [...entries.values()];
    for (const listener of listeners) listener();
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot: () => snapshot,
    render(view: PreviewView, node: React.ReactNode) {
      const portal = createPortal(node, view.container, view.id);
      entries.set(view, portal);
      publish();
      return () => {
        // 同次布局提交可把容器交给另一个窗格，保留原编辑器实例。
        queueMicrotask(() => {
          if (entries.get(view) !== portal) return;
          entries.delete(view);
          publish();
        });
      };
    },
  };
}

export const ExecutionPreviewHost = createContext<ReturnType<typeof createPreviewHost> | undefined>(undefined);

export function ExecutionPreviewPortals() {
  const host = useContext(ExecutionPreviewHost)!;
  return useSyncExternalStore(host.subscribe, host.snapshot);
}

export function ExecutionPreviewOutlet({view, children, activate, ...props}: {
  view: PreviewView;
  children: React.ReactNode;
  activate(): void;
} & React.HTMLAttributes<HTMLDivElement>) {
  const host = useContext(ExecutionPreviewHost);
  const outlet = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = outlet.current;
    if (!host || !node) return;
    node.appendChild(view.container);
    return () => {
      if (view.container.parentNode === node) node.removeChild(view.container);
    };
  }, [host, view]);
  useLayoutEffect(() => host?.render(view,
    <div style={{display:"contents"}} onPointerDownCapture={activate} onFocusCapture={activate}>{children}</div>
  ), [host, view, children, activate]);
  return <div {...props} ref={outlet}>{host ? null : children}</div>;
}
