import { Component, type ErrorInfo, type ReactNode } from "react";
import { reportRendererError } from "@/platform/diagnostics/report-error";
import { CrashSurface } from "../shell/CrashSurface";
import { ThemeProvider } from "../theme";

type Props = { children: ReactNode; fallback?: (error: Error | null, componentStack: string | null) => ReactNode };

type State = { hasError: boolean; caughtError: Error | null; componentStack: string | null };

/** A render error shows the crash surface. */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, caughtError: null, componentStack: null };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, caughtError: error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("ErrorBoundary caught:", error, info);
    reportRendererError({
      kind: "react",
      message: error.message,
      stack: error.stack,
      source: info.componentStack?.trim().split("\n")[0]?.trim(),
    });
    this.setState({ caughtError: error, componentStack: info.componentStack ?? null });
  }

  render() {
    if (!this.state.hasError) return this.props.children;
    const { caughtError, componentStack } = this.state;
    return this.props.fallback ? this.props.fallback(caughtError, componentStack) : (
      <ThemeProvider>
        <CrashSurface error={caughtError} componentStack={componentStack} />
      </ThemeProvider>
    );
  }
}
