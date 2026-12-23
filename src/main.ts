import { App } from "./ui/app";
import "./styles.css";

const root = document.getElementById("app");
if (root) {
  void new App(root).init();
}

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`);
  });
}
