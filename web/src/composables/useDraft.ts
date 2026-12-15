import { computed, reactive, ref, watch, nextTick, type Ref } from "vue";
import type { BlobRef } from "../core/api.ts";

interface Attachment { file: File; progress?: number; blob?: BlobRef; preview?: string; error?: string }
interface Draft { text: string; files: Attachment[]; warning?: string }
const drafts = new Map<string, Draft>();

export function useDraft(key: Ref<string>, upload: (file: File, progress?: (n: number) => void) => Promise<BlobRef>) {
  const draft = computed(() => {
    const id = `pcp.draft.${key.value}`;
    let item = drafts.get(id);
    if (!item) {
      let text = "";
      try { text = sessionStorage.getItem(id) ?? ""; } catch { /* private tab */ }
      item = reactive({ text, files: [] });
      drafts.set(id, item);
    }
    return item;
  });
  const textarea = ref<HTMLTextAreaElement>();
  watch([key, () => draft.value.text], async ([id, text]) => {
    try {
      if (text) sessionStorage.setItem(`pcp.draft.${id}`, text);
      else sessionStorage.removeItem(`pcp.draft.${id}`);
    } catch { /* keep the in-memory draft */ }
    await nextTick();
    const node = textarea.value;
    if (node) {
      node.style.height = "auto";
      node.style.height = `${node.scrollHeight + 2}px`;
    }
  }, {flush:"sync", immediate:true});

  async function start(item: Attachment) {
    item.error = undefined;
    item.progress = 0;
    try { item.blob = await upload(item.file, n => { item.progress = n; }); }
    catch (e) { item.error = e instanceof Error ? e.message : "上传失败"; }
  }
  function add(files: FileList | null) {
    const current = draft.value;
    current.warning = undefined;
    for (const file of Array.from(files ?? [])) {
      if (file.size > 16 * 1048576 || current.files.length >= 6 || current.files.reduce((s,f) => s + f.file.size, file.size) > 32 * 1048576) {
        current.warning = "每条最多 6 个附件，单个 16 MB，合计 32 MB。超限文件未加入。";
        continue;
      }
      const item: Attachment = reactive({file, preview: file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined});
      current.files.push(item);
      void start(item);
    }
  }
  function remove(index: number) {
    const [item] = draft.value.files.splice(index,1);
    if (item?.preview) URL.revokeObjectURL(item.preview);
    draft.value.warning = undefined;
  }
  function clear() {
    draft.value.text = "";
    while (draft.value.files.length) remove(0);
    draft.value.warning = undefined;
  }
  return {draft, textarea, add, remove, start, clear};
}
