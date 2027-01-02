import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';

interface ModalIsolationContextValue {
  openCount: number;
  registerModal: () => () => void;
}

const ModalIsolationContext = createContext<ModalIsolationContextValue | null>(null);

/**
 * Ref-counted modal isolation provider shared by all ModalShell dialogs and CommandPalette.
 * Drives `inert` isolation on both the main workspace shell and ToastProvider viewport.
 */
export function ModalIsolationProvider({ children }: { children: ReactNode }) {
  const [openCount, setOpenCount] = useState(0);

  const registerModal = useCallback(() => {
    setOpenCount((c) => c + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      setOpenCount((c) => Math.max(0, c - 1));
    };
  }, []);

  const value = useMemo(
    () => ({ openCount, registerModal }),
    [openCount, registerModal],
  );

  return (
    <ModalIsolationContext.Provider value={value}>
      {children}
    </ModalIsolationContext.Provider>
  );
}

/** Returns true while at least one registered modal dialog is open. */
export function useIsAnyModalOpen(): boolean {
  const ctx = useContext(ModalIsolationContext);
  return (ctx?.openCount ?? 0) > 0;
}

/** Registers a mounted/open modal dialog with ModalIsolationProvider. */
export function useRegisterModal(active: boolean): void {
  const ctx = useContext(ModalIsolationContext);
  const registerModal = ctx?.registerModal;

  useEffect(() => {
    if (!active || !registerModal) return;
    return registerModal();
  }, [active, registerModal]);
}
