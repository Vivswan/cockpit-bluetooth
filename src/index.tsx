import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

function App() {
  return <h1>Bluetooth</h1>;
}

const container = document.getElementById("app");
if (container) {
  createRoot(container).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
