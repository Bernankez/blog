<script setup lang="ts">
import type { SearchResult } from "minisearch";
import type { Ref } from "vue";
import type { ModalTranslations } from "../../local-search";
import type { ThemeConfig } from "../../types";
import localSearchIndex from "@localSearchIndex";
import { computedAsync, debouncedWatch, onKeyStroke, useEventListener, useLocalStorage, useMediaQuery, useResizeObserver, useScrollLock, useSessionStorage } from "@vueuse/core";
import { useFocusTrap } from "@vueuse/integrations/useFocusTrap";
import Mark from "mark.js";
import MiniSearch from "minisearch";
import { dataSymbol, inBrowser, useData, useRouter } from "vitepress";
import { tokenizeSearchText } from "vitepress/dist/client/shared.js";
import { computed, createApp, markRaw, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch, watchEffect, watchPostEffect } from "vue";
import { escapeRegExp, pathToFile } from "../../utils";
import { LRUCache } from "../../utils/lru";
import { createSearchTranslate } from "../../utils/translation";
import BAgentSearch from "./BAgentSearch.vue";

const emit = defineEmits<{
  close: [];
}>();

const asking = ref(false);
const track = ref<HTMLElement>();
const pill = ref<{ transform: string; width: string }>();
function measure() {
  const button = track.value?.querySelectorAll("button")[Number(asking.value)];
  pill.value = button ? { transform: `translateX(${button.offsetLeft}px)`, width: `${button.offsetWidth}px` } : undefined;
}
watchPostEffect(measure);
useResizeObserver(track, measure);
const agent = ref<InstanceType<typeof BAgentSearch>>();
watch(asking, (ai) => {
  if (!ai) {
    nextTick(() => focusSearchInput(false));
  }
});
const el = ref<HTMLElement>();
const resultsEl = ref<HTMLElement>();

const searchIndexData = shallowRef(localSearchIndex);

if (import.meta.hot) {
  import.meta.hot.accept("@localSearchIndex", (m) => {
    if (m) {
      searchIndexData.value = m.default;
    }
  });
}

interface Result {
  title: string;
  titles: string[];
  text?: string;
}

const vitePressData = useData<ThemeConfig>();
const { theme, localeIndex } = vitePressData;
// @see https://github.com/vueuse/vueuse/issues/3240
const { activate } = useFocusTrap(el as any, {
  immediate: true,
  allowOutsideClick: true,
  clickOutsideDeactivates: true,
  escapeDeactivates: false,
});
const searchIndex = computedAsync(async () =>
  markRaw(
    MiniSearch.loadJSON<Result>(
      (await searchIndexData.value[localeIndex.value]?.())?.default,
      {
        fields: ["title", "titles", "text"],
        storeFields: ["title", "titles"],
        tokenize: tokenizeSearchText,
        searchOptions: {
          fuzzy: 0.2,
          prefix: true,
          boost: { title: 4, text: 2, titles: 1 },
          ...(theme.value.search?.options?.miniSearch?.searchOptions),
        },
        ...(theme.value.search?.options?.miniSearch?.options),
      },
    ),
  ),
);

// Use indexed question headings rather than asking the agent to invent starters.
const questionPool = computed(() => {
  const questions = new Set<string>();
  for (const hit of searchIndex.value?.search(MiniSearch.wildcard) ?? []) {
    let title = hit.title.split(/[?？]/u)[0].trim();
    if (/^(?:是什么|能干什么)$/u.test(title) && hit.titles?.length) {
      title = `${hit.titles.at(-1)}${title}`;
    }
    if (title.length >= 5 && title.length <= 32 && /什么|如何|哪些|怎么|怎样/u.test(title) && !title.startsWith("我")) {
      questions.add(`${title}？`);
    }
  }
  return [...questions];
});

const disableQueryPersistence = computed(() => theme.value.search?.options?.disableQueryPersistence === true);

const filterText = disableQueryPersistence.value ? ref("") : useSessionStorage("vitepress:local-search-filter", "");

const showDetailedList = useLocalStorage(
  "blog:search:show-preview",
  theme.value.search?.options?.detailedView === true,
  { writeDefaults: false },
);

const disableDetailedView = computed(() => theme.value.search?.options?.detailedView === false);

const buttonText = computed(() => {
  const options = theme.value.search?.options;

  return (
    options?.locales?.[localeIndex.value]?.translations?.button?.buttonText
    || options?.translations?.button?.buttonText
    || "Search"
  );
});

watchEffect(() => {
  if (disableDetailedView.value) {
    showDetailedList.value = false;
  }
});

const results: Ref<(SearchResult & Result)[]> = shallowRef([]);

const enableNoResults = ref(false);

watch(filterText, () => {
  enableNoResults.value = false;
});

const mark = computedAsync(async () => {
  if (!resultsEl.value) {
    return;
  }
  return markRaw(new Mark(resultsEl.value));
}, null);

const cache = new LRUCache<string, Map<string, string>>(16); // 16 files

debouncedWatch(
  () => [searchIndex.value, filterText.value, showDetailedList.value] as const,
  async ([index, filterTextValue, showDetailedListValue], old, onCleanup) => {
    if (old?.[0] !== index) {
      // in case of hmr
      cache.clear();
    }

    let canceled = false;
    onCleanup(() => {
      canceled = true;
    });

    if (!index) {
      return;
    }

    // Search
    results.value = index.search(filterTextValue).slice(0, 16) as (SearchResult & Result)[];
    enableNoResults.value = true;

    // Highlighting
    const mods = showDetailedListValue ? await Promise.all(results.value.map(r => fetchExcerpt(r.id))) : [];
    if (canceled) {
      return;
    }
    for (const { id, mod } of mods) {
      const mapId = id.slice(0, id.indexOf("#"));
      let map = cache.get(mapId);
      if (map) {
        continue;
      }
      map = new Map();
      cache.set(mapId, map);
      const comp = mod.default ?? mod;
      if (comp?.render || comp?.setup) {
        const app = createApp(comp);
        // Silence warnings about missing components
        app.config.warnHandler = () => {};
        app.provide(dataSymbol, vitePressData);
        Object.defineProperties(app.config.globalProperties, {
          $frontmatter: {
            get() {
              return vitePressData.frontmatter.value;
            },
          },
          $params: {
            get() {
              return vitePressData.page.value.params;
            },
          },
        });
        const div = document.createElement("div");
        app.mount(div);
        const headings = div.querySelectorAll("h1, h2, h3, h4, h5, h6");
        headings.forEach((el) => {
          const href = el.querySelector("a")?.getAttribute("href");
          const anchor = href?.startsWith("#") && href.slice(1);
          if (!anchor) {
            return;
          }
          let html = "";
          // eslint-disable-next-line no-cond-assign
          while ((el = el.nextElementSibling!) && !/^h[1-6]$/i.test(el.tagName)) {
            html += el.outerHTML;
          }
          map!.set(anchor, html);
        });
        app.unmount();
      }
      if (canceled) {
        return;
      }
    }

    const terms = new Set<string>();

    results.value = results.value.map((r) => {
      const [id, anchor] = r.id.split("#");
      const map = cache.get(id);
      const text = map?.get(anchor) ?? "";
      for (const term in r.match) {
        terms.add(term);
      }
      return { ...r, text };
    });

    await nextTick();
    if (canceled) {
      return;
    }

    await new Promise((r) => {
      mark.value?.unmark({
        done: () => {
          mark.value?.markRegExp(formMarkRegex(terms), { done: r });
        },
      });
    });

    const excerpts = el.value?.querySelectorAll(".result .excerpt") ?? [];
    for (const excerpt of excerpts) {
      excerpt
        .querySelector("mark[data-markjs=\"true\"]")
        ?.scrollIntoView({ block: "center" });
    }
    // FIXME: without this whole page scrolls to the bottom
    resultsEl.value?.firstElementChild?.scrollIntoView({ block: "start" });
  },
  { debounce: 200, immediate: true },
);

async function fetchExcerpt(id: string) {
  const file = pathToFile(id.slice(0, id.indexOf("#")));
  try {
    if (!file) {
      throw new Error(`Cannot find file for id: ${id}`);
    }
    return { id, mod: await import(/* @vite-ignore */ file) };
  }
  catch (e) {
    console.error(e);
    return { id, mod: {} };
  }
}

/* Search input focus */

const searchInput = ref<HTMLInputElement>();
function focusSearchInput(select = true) {
  searchInput.value?.focus();
  if (select) {
    searchInput.value?.select();
  }
}

onMounted(() => {
  focusSearchInput();
});

function onSearchBarClick(event: PointerEvent) {
  if (event.pointerType === "mouse") {
    focusSearchInput();
  }
}

/* Search keyboard selection */

const touchSearch = useMediaQuery("(pointer: coarse)");
const selectedIndex = ref(-1);
const disableMouseOver = ref(true);
const rowCount = computed(() => results.value.length);

watch([filterText, touchSearch], () => {
  selectedIndex.value = !touchSearch.value && rowCount.value ? 0 : -1;
  scrollToSelectedResult();
}, { immediate: true });

watch(rowCount, (count) => {
  if (selectedIndex.value >= count || selectedIndex.value < 0) {
    selectedIndex.value = touchSearch.value || !count ? -1 : 0;
  }
});

function scrollToSelectedResult() {
  nextTick(() => {
    const selectedEl = document.querySelector(".result.selected");
    selectedEl?.scrollIntoView({ block: "nearest" });
  });
}

onKeyStroke("ArrowUp", (event) => {
  if (asking.value) {
    return;
  }
  event.preventDefault();
  selectedIndex.value--;
  if (selectedIndex.value < 0) {
    selectedIndex.value = rowCount.value - 1;
  }
  disableMouseOver.value = true;
  scrollToSelectedResult();
});

onKeyStroke("ArrowDown", (event) => {
  if (asking.value) {
    return;
  }
  event.preventDefault();
  selectedIndex.value++;
  if (selectedIndex.value >= rowCount.value) {
    selectedIndex.value = rowCount.value ? 0 : -1;
  }
  disableMouseOver.value = true;
  scrollToSelectedResult();
});

const router = useRouter();

function submitSearch() {
  if (selectedIndex.value < 0) {
    if (touchSearch.value) {
      searchInput.value?.blur();
    }
    return;
  }

  const selectedPackage = results.value[selectedIndex.value];
  if (selectedPackage) {
    router.go(selectedPackage.id);
    emit("close");
  }
}

onKeyStroke("Escape", () => {
  if (asking.value) {
    agent.value?.back();
  }
  else {
    emit("close");
  }
});

// Translations
const defaultTranslations: { modal: ModalTranslations } = {
  modal: {
    searchResultTitle: "Documentation",
    askAiPlaceholder: "Didn't find it in the docs? Ask AI to help",
    displayDetails: "Display detailed list",
    resetButtonTitle: "Reset search",
    backButtonTitle: "Close search",
    noResultsText: "No results for",
    footer: {
      selectText: "to select",
      selectKeyAriaLabel: "enter",
      navigateText: "to navigate",
      navigateUpKeyAriaLabel: "up arrow",
      navigateDownKeyAriaLabel: "down arrow",
      closeText: "to close",
      closeKeyAriaLabel: "escape",
    },
  },
};

const translate = createSearchTranslate(defaultTranslations);

// Back

onMounted(() => {
  // Prevents going to previous site
  window.history.pushState(null, "", null);
});

useEventListener("popstate", (event) => {
  event.preventDefault();
  emit("close");
});

/** Lock body */
const isLocked = useScrollLock(inBrowser ? document.body : null);

onMounted(() => {
  nextTick(() => {
    isLocked.value = true;
    nextTick().then(() => activate());
  });
});

onBeforeUnmount(() => {
  isLocked.value = false;
});

function resetSearch() {
  filterText.value = "";
  nextTick().then(() => focusSearchInput(false));
}

function formMarkRegex(terms: Set<string>) {
  return new RegExp(
    [...terms]
      .sort((a, b) => b.length - a.length)
      .map(term => `(${escapeRegExp(term)})`)
      .join("|"),
    "gi",
  );
}

function onMouseMove(e: MouseEvent) {
  if (!disableMouseOver.value) {
    return;
  }
  const el = (e.target as HTMLElement)?.closest<HTMLAnchorElement>(".result");
  // eslint-disable-next-line ts/no-non-null-asserted-optional-chain
  const index = Number.parseInt(el?.dataset.index!);
  if (index >= 0 && index !== selectedIndex.value) {
    selectedIndex.value = index;
  }
  disableMouseOver.value = false;
}
</script>

<template>
  <Teleport to="body">
    <div
      ref="el"
      role="dialog"
      aria-modal="true"
      aria-label="搜索博客"
      class="b-local-search-box"
    >
      <div class="backdrop" @click="$emit('close')"></div>

      <div class="shell">
        <header class="modal-header" :class="{ 'agent-header': asking }">
          <div ref="track" class="mode-switch" role="group" aria-label="搜索模式" @keydown.tab.exact.prevent="asking = !asking">
            <span v-if="pill" class="mode-pill" :style="pill" aria-hidden="true"></span>
            <button type="button" :aria-pressed="!asking" @click="asking = false">
              搜索
            </button>
            <button type="button" :aria-pressed="asking" @click="asking = true">
              <span class="i-lucide-sparkles" aria-hidden="true"></span>AI
            </button>
          </div>
          <form
            v-show="!asking"
            class="search-bar"
            @pointerup="onSearchBarClick($event)"
            @submit.prevent="submitSearch"
          >
            <label
              id="localsearch-label"
              :title="buttonText"
              for="localsearch-input"
            >
              <div class="search-icon i-lucide-search"></div>
            </label>
            <input
              id="localsearch-input"
              ref="searchInput"
              v-model="filterText"
              :aria-activedescendant="selectedIndex > -1 ? (`localsearch-item-${selectedIndex}`) : undefined"
              aria-autocomplete="both"
              :aria-controls="rowCount ? 'localsearch-list' : undefined"
              role="combobox"
              :aria-expanded="!!rowCount"
              aria-labelledby="localsearch-label"
              autocapitalize="off"
              autocomplete="off"
              autocorrect="off"
              class="search-input"
              :enterkeyhint="touchSearch && selectedIndex < 0 ? 'search' : 'go'"
              maxlength="64"
              :placeholder="buttonText"
              spellcheck="false"
              @focus="touchSearch && (selectedIndex = -1)"
              @keydown.tab.exact.prevent="asking = true"
            />
            <div v-if="filterText" class="search-actions">
              <button
                class="clear-button"
                type="button"
                :title="translate('modal.resetButtonTitle')"
                @click="resetSearch"
              >
                <span class="i-lucide-delete" aria-hidden="true"></span>
              </button>
            </div>
          </form>
          <div class="search-actions header-actions">
            <div v-if="asking" id="agent-header-actions" class="search-actions"></div>
            <button
              v-else-if="!disableDetailedView"
              class="toggle-layout-button"
              type="button"
              :class="{ 'detailed-list': showDetailedList }"
              :aria-pressed="showDetailedList"
              :title="translate('modal.displayDetails')"
              @click="showDetailedList = !showDetailedList"
            >
              <span class="i-lucide-layout-list"></span>
            </button>
            <button type="button" title="关闭弹窗" aria-label="关闭弹窗" @click="emit('close')">
              <span class="i-lucide-x"></span>
            </button>
          </div>
        </header>
        <BAgentSearch v-if="asking" ref="agent" :question-pool="questionPool" @back="asking = false" @close="emit('close')" />

        <p v-if="!asking && !filterText.trim()" class="modal-empty empty-search">
          <span class="i-lucide-search" aria-hidden="true"></span>输入关键词搜索文档
        </p>
        <ul
          v-show="!asking && filterText.trim()"
          id="localsearch-list"
          ref="resultsEl"
          role="listbox"
          aria-labelledby="localsearch-label"
          class="results"
          @mousemove="onMouseMove"
        >
          <li
            v-for="(p, index) in results"
            :id="`localsearch-item-${index}`"
            :key="p.id"
            :aria-selected="selectedIndex === index"
            role="option"
          >
            <a
              :href="p.id"
              class="result"
              :class="{
                selected: selectedIndex === index,
              }"
              :aria-label="[...p.titles, p.title].join(' > ')"
              :data-index="index"
              @mouseenter="!disableMouseOver && (selectedIndex = index)"
              @focusin="selectedIndex = index"
              @click="$emit('close')"
            >
              <div>
                <div class="titles">
                  <span class="title-icon">#</span>
                  <span
                    v-for="(t, i) in p.titles"
                    :key="i"
                    class="title"
                  >
                    <span class="text" v-html="t"></span>
                    <div class="i-lucide-chevron-right text-sm"></div>
                  </span>
                  <span class="title main">
                    <span class="text" v-html="p.title"></span>
                  </span>
                </div>

                <div v-if="showDetailedList" class="excerpt-wrapper">
                  <div v-if="p.text" class="excerpt" inert>
                    <div class="b-doc" v-html="p.text"></div>
                  </div>
                  <div class="excerpt-gradient-bottom"></div>
                  <div class="excerpt-gradient-top"></div>
                </div>
              </div>
            </a>
          </li>
          <li
            v-if="filterText && !results.length && enableNoResults"
            class="no-results"
          >
            {{ translate('modal.noResultsText') }} "<strong>{{ filterText }}</strong>"
          </li>
        </ul>

        <div v-show="!asking" class="search-keyboard-shortcuts">
          <span>
            <kbd :aria-label="translate('modal.footer.navigateUpKeyAriaLabel')">
              <div class="navigate-icon i-lucide-arrow-up"></div>
            </kbd>
            <kbd :aria-label="translate('modal.footer.navigateDownKeyAriaLabel')">
              <div class="navigate-icon i-lucide-arrow-down"></div>
            </kbd>
            {{ translate('modal.footer.navigateText') }}
          </span>
          <span>
            <kbd :aria-label="translate('modal.footer.selectKeyAriaLabel')">
              <div class="navigate-icon i-lucide-corner-down-left"></div>
            </kbd>
            {{ translate('modal.footer.selectText') }}
          </span>
          <span>
            <kbd :aria-label="translate('modal.footer.closeKeyAriaLabel')">esc</kbd>
            {{ translate('modal.footer.closeText') }}
          </span>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
@import "../../styles/components/b-local-search-box.css";

.b-local-search-box .title-icon {
  display: none;
}

.b-local-search-box .result.selected .excerpt-gradient-top {
  background: linear-gradient(var(--b-local-search-result-selected-bg), transparent) !important;
}

.b-local-search-box .result.selected .excerpt-gradient-bottom {
  background: linear-gradient(transparent, var(--b-local-search-result-selected-bg)) !important;
}
</style>
