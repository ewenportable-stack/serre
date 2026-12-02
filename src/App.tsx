import { useEffect, useState } from "react";
import { AppLayout } from "./components/Layout/AppLayout";
import { LivePage } from "./components/Live/LivePage";
import { useEditorStore } from "./store/editorStore";

type Page = "editor" | "live";

function App() {
  const [page, setPage] = useState<Page>("live");
  const loadFromServer = useEditorStore((s) => s.loadFromServer);

  useEffect(() => {
    loadFromServer();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="app-shell">
      {page === "editor" ? (
        <AppLayout onBackToLive={() => setPage("live")} />
      ) : (
        <LivePage onEdit={() => setPage("editor")} />
      )}
    </div>
  );
}

export default App;
