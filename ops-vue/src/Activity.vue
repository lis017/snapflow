<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef } from 'vue';

const rowHeight = 36;
const overscan = 5;
const rows = shallowRef([]);
const query = ref('');
const selectedId = ref(null);
const viewport = ref(null);
const message = ref('');
const scrollTop = ref(0);
const viewportHeight = ref(0);
let resize;
let load = 0;
const filtered = computed(() => {
  const term = query.value.trim().toLowerCase();
  return term ? rows.value.filter(row => row.summary.toLowerCase().includes(term)) : rows.value;
});
const selectedIndex = computed(() => filtered.value.findIndex(row => row.id === selectedId.value));
const selected = computed(() => filtered.value[selectedIndex.value]);
const start = computed(() => Math.max(0, Math.floor(scrollTop.value / rowHeight) - overscan));
const end = computed(() => Math.min(filtered.value.length,
  Math.ceil((scrollTop.value + viewportHeight.value) / rowHeight) + overscan));
const windowRows = computed(() => filtered.value.slice(start.value, end.value));
const activeOption = computed(() => selected.value && selectedIndex.value >= start.value && selectedIndex.value < end.value
  ? 'activity-' + selected.value.id : undefined);

function syncViewport() {
  scrollTop.value = viewport.value.scrollTop;
  viewportHeight.value = viewport.value.clientHeight;
}

onMounted(() => {
  syncViewport();
  resize = new ResizeObserver(syncViewport);
  resize.observe(viewport.value);
});
onUnmounted(() => resize?.disconnect());

async function readFile(event) {
  const request = ++load;
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    if (file.size > 20 * 1024 * 1024) throw new Error('limit');
    const incoming = JSON.parse(await file.text());
    if (!Array.isArray(incoming) || incoming.length > 100_000) throw new Error('format');
    const unique = new Set();
    const validated = incoming.map(({ id, summary }) => {
      if (!Number.isSafeInteger(id) || id < 1 || unique.has(id) ||
          typeof summary !== 'string' || summary.length === 0 || summary.length > 250) throw new Error('row');
      unique.add(id);
      return { id, summary };
    });
    if (request !== load) return;
    message.value = '';
    rows.value = validated;
    selectedId.value = null;
    viewport.value.scrollTop = 0;
    syncViewport();
    await nextTick();
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (request === load) performance.mark('activity-paint');
    }));
  } catch {
    if (request === load) message.value = '활동 파일 형식을 확인해 주세요.';
  }
}

function choose(index) {
  const item = filtered.value[index];
  if (!item) return;
  selectedId.value = item.id;
  const top = index * rowHeight;
  const view = viewport.value;
  if (top < view.scrollTop) view.scrollTop = top;
  else if (top + rowHeight > view.scrollTop + view.clientHeight) view.scrollTop = top + rowHeight - view.clientHeight;
  syncViewport();
}

function key(event) {
  const current = selectedIndex.value;
  const last = filtered.value.length - 1;
  const next = { Home: 0, End: last, ArrowDown: Math.min(last, current + 1), ArrowUp: Math.max(0, current - 1) }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  choose(next);
}

function filterChanged() {
  selectedId.value = null;
  viewport.value.scrollTop = 0;
  syncViewport();
}
</script>

<template>
  <main>
    <h1>운영 활동</h1>
    <fieldset>
      <label>활동 파일 <input type="file" accept="application/json,.json" @change="readFile"></label>
      <label>요약 검색 <input v-model="query" type="search" @input="filterChanged"></label>
    </fieldset>
    <p v-if="message" role="alert">{{ message }}</p>
    <p role="status">{{ filtered.length }}건</p>
    <div ref="viewport" class="viewport" data-viewport role="listbox" aria-label="운영 활동 목록" tabindex="0"
         :aria-activedescendant="activeOption" @keydown="key" @scroll.passive="syncViewport">
      <ol class="track" role="presentation" :style="{height: filtered.length * rowHeight + 'px'}">
        <li v-for="(row, index) in windowRows" :id="'activity-' + row.id" :key="row.id" role="option" class="row"
            :aria-selected="row.id === selectedId" :aria-posinset="start + index + 1" :aria-setsize="filtered.length"
            :style="{ transform: 'translateY(' + (start + index) * rowHeight + 'px)' }" @click="choose(start + index)">
          <span>{{ row.id }}</span><span class="summary">{{ row.summary }}</span>
        </li>
      </ol>
    </div>
    <p v-if="selected" class="selected" data-selection>{{ selected.summary }}</p>
  </main>
</template>
