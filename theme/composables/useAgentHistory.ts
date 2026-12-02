import { useLocalStorage } from "@vueuse/core";
import { generateTitle } from "../utils/agentSearch";

export interface Message { role: "user" | "assistant"; text: string; notice?: string; stopped?: boolean }
export interface Session { id: string; messages: Message[]; title?: string; updated?: number }

function normalizeTitle(text: string) {
  const title = text.split(/\r?\n/u, 1)[0]
    .replace(/^\s*#+\s*/u, "")
    .replace(/^\s*(?:title|标题)\s*[:：-]\s*/iu, "")
    .replace(/^[\s"'`“‘《]+|[\s"'`”’》]+$/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  const characters = Array.from(title);
  return characters.length > 60 ? `${characters.slice(0, 59).join("")}…` : title;
}

export function sessionTitle(session: Session) {
  return session.title || normalizeTitle(session.messages.find(m => m.role === "user")?.text ?? "") || "新会话";
}

export function useAgentHistory() {
  const history = useLocalStorage<Session[]>("blog:ai-history:v1", [], { flush: "sync" });

  function save(id: string, messages: Message[], resetTitle = false) {
    const previous = history.value.find(s => s.id === id);
    const session = { id, messages: messages.slice(-40), title: resetTitle ? undefined : previous?.title, updated: Date.now() };
    history.value = [session, ...history.value.filter(s => s.id !== id)].slice(0, 20);
    void titleSession(session);
  }

  function remove(id: string) {
    history.value = history.value.filter(s => s.id !== id);
  }

  async function titleSession(session: Session) {
    const current = history.value.find(s => s.id === session.id);
    if (!current || current.title) {
      return;
    }
    const question = current.messages.find(m => m.role === "user")?.text ?? "";
    const fallback = sessionTitle(current);
    // Persist the fallback first: titling never blocks chat or repeats on every history visit.
    history.value = history.value.map(s => s.id === session.id ? { ...s, title: fallback } : s);
    try {
      const title = normalizeTitle(await generateTitle(question) ?? "");
      if (title) {
        // Update only the original conversation, never resurrect a deleted one or overwrite an edit.
        history.value = history.value.map(s => s.id === session.id && s.title === fallback && s.messages.find(m => m.role === "user")?.text === question ? { ...s, title } : s);
      }
    }
    catch {
      // Keep the fallback on timeouts, network failures, and invalid model output.
    }
  }

  return { history, save, remove, titleSession };
}
