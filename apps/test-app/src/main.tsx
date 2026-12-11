import "@fontsource-variable/recursive";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.js";
import { SuccessToastProvider } from "./components/success_toast.js";
import "./styles.css";

declare const __CALTRA_REAL_API_AVAILABLE__: boolean;
declare const __CALTRA_DEFAULT_CONNECTION__: "stub" | "real";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SuccessToastProvider>
      <App realApiAvailable={__CALTRA_REAL_API_AVAILABLE__} defaultConnection={__CALTRA_DEFAULT_CONNECTION__} />
    </SuccessToastProvider>
  </StrictMode>,
);
