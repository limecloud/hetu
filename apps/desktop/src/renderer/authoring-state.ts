import {useCallback, useEffect, useRef, useState} from "react";
import {sameWork, type WorkRef} from "@hetu/plugin-sdk";
import {newerPreferences} from "@hetu/workbench-ui";
import {desktop} from "./bridge.ts";
import {applyPreferences, watchPreferences} from "./preferences.tsx";

export interface InitialAuthoringRoute {
  work_ref: WorkRef;
  task_id?: string;
  submission_ref?: {submission_id: string; sha256: string};
}

/** 两端共享作品业务状态；导航和执行端由各自应用装配。 */
export function useAuthoringState(onInitial?: (route: InitialAuthoringRoute) => void) {
  const [state, setRawState] = useState<any>({plugins: [], views: []});
  const [works, setWorks] = useState<any[]>([]);
  const [notice, setNotice] = useState("");
  const [libraryError, setLibraryError] = useState("");
  const [operationBusy, setBusy] = useState(false);
  const [initializing, setInitializing] = useState(true);
  const currentState = useRef(state);
  currentState.current = state;
  const initialRoute = useRef(onInitial);
  initialRoute.current = onInitial;
  const pendingRoute = useRef((window as any).hetuWorkbenchInitial as InitialAuthoringRoute | undefined);
  const setState = useCallback((next: any) => setRawState((current: any) => {
    const value = typeof next === "function" ? next(current) : next;
    return {...value, preferences: newerPreferences(current.preferences ?? {}, value.preferences ?? current.preferences ?? {})};
  }), []);
  const readLibrary = useCallback(async (isCurrent: () => boolean, expectedEpoch?: number) => {
    try {
      let value = await desktop.library("refresh");
      if (!isCurrent()) return;
      const pending = pendingRoute.current;
      const route = pending?.work_ref ? pending : undefined;
      // 打开回执丢失时，刷新可能已读回原入口成功打开的作品。
      const alreadyOpened = route !== undefined && sameWork(value.work, route.work_ref);
      if (expectedEpoch !== undefined && value.epoch !== expectedEpoch && !alreadyOpened) return;
      if (route && value.work && !alreadyOpened) {
        pendingRoute.current = undefined;
      } else if (route && value.works?.some((item: any) => sameWork(item.work_ref, route.work_ref))) {
        if (!value.work) {
          value = await desktop.library("open", {work_ref: route.work_ref});
          if (!isCurrent()) return;
          if (!sameWork(value.work, route.work_ref)) value = await desktop.select(route.work_ref);
          if (!isCurrent()) return;
        }
        pendingRoute.current = undefined;
        if (sameWork(value.work, route.work_ref)) initialRoute.current?.(route);
      }
      setState(value);
      setWorks(value.works ?? []);
      setLibraryError("");
    } catch (error) {
      if (isCurrent()) setLibraryError((error as Error).message);
    }
  }, [setState]);
  const refreshLibrary = useCallback(async () => {
    const {epoch} = currentState.current;
    await readLibrary(() => currentState.current.epoch === epoch, epoch);
  }, [readLibrary]);
  const refresh = useCallback(async (target?: WorkRef, preserveWork = false) => {
    const initial = currentState.current;
    if (target && (!initial.work || !sameWork(initial.work, target))) return;
    try {
      const value = await desktop.library("refresh", target ? {work_ref: target} : undefined);
      const current = currentState.current;
      if (value.epoch !== initial.epoch || current.epoch !== initial.epoch || target && (!current.work || !sameWork(current.work, target) || !sameWork(value.work, target))) return;
      // 页面已消费原变更；刷新登记投影时保持当前正文及恢复稿。
      setState(preserveWork && target ? {...value, work: current.work} : value);
      setWorks(value.works ?? []);
    } catch (error) {
      if (currentState.current.epoch === initial.epoch) setNotice((error as Error).message);
    }
  }, []);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setNotice("");
    try { await action(); }
    catch (error) { setNotice((error as Error).message); }
    finally { setBusy(false); }
  };
  useEffect(() => {
    let mounted = true;
    void (async () => {
      try {
        const initial = await desktop.state();
        if (!mounted) return;
        setState(initial); setWorks(initial.works ?? []);
        await readLibrary(() => mounted);
      } catch (error) {
        if (mounted) setLibraryError((error as Error).message);
      }
    })().finally(() => { if (mounted) setInitializing(false); });
    return () => { mounted = false; };
  }, [readLibrary, setState]);
  useEffect(() => {
    const changed = (event: Event) => void refresh((event as CustomEvent).detail?.work_ref, true);
    window.addEventListener("hetu:work-changed", changed);
    return () => window.removeEventListener("hetu:work-changed", changed);
  }, [refresh]);
  useEffect(() => watchPreferences(value => setState((current: any) => ({...current, preferences: newerPreferences(current.preferences ?? {}, value)}))), []);
  useEffect(() => { if (state.preferences) applyPreferences(state.preferences); }, [state.preferences]);
  return {state, setState, currentState, works, setWorks, notice, setNotice, libraryError, refreshLibrary, initializing, busy: initializing || operationBusy, run, refresh};
}
