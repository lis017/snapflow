<script setup>
import { computed, nextTick, ref } from 'vue';

const rowHeight = 36;
const rows = ref([]);
const query = ref('');
const selectedId = ref(null);
const viewport = ref(null);
const message = ref('');
let load = 0;
const filtered = computed(() => {
  const term = query.value.trim().toLowerCase();
  return term ? rows.value.filter(row => row.summary.toLowerCase().includes(term)) : rows.value;
});
const selected = computed(() => filtered.value.find(row => row.id === selectedId.value));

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
}

function key(event) {
  const current = filtered.value.findIndex(row => row.id === selectedId.value);
  const last = filtered.value.length - 1;
  const next = { Home: 0, End: last, ArrowDown: Math.min(last, current + 1), ArrowUp: Math.max(0, current - 1) }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  choose(next);
}

function filterChanged() {
  selectedId.value = null;
  viewport.value.scrollTop = 0;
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
         :aria-activedescendant="selected ? 'activity-' + selected.id : undefined" @keydown="key">
      <ol class="track" role="presentation" :style="{height: filtered.length * rowHeight + 'px'}">
        <li v-for="(row, index) in filtered" :id="'activity-' + row.id" :key="row.id" role="option" class="row"
            :aria-selected="row.id === selectedId" :aria-posinset="index + 1" :aria-setsize="filtered.length"
            :style="{ transform: 'translateY(' + index * rowHeight + 'px)' }" @click="choose(index)">
          <span>{{ row.id }}</span><span class="summary">{{ row.summary }}</span>
        </li>
      </ol>
    </div>
    <p v-if="selected" class="selected" data-selection>{{ selected.summary }}</p>
  </main>
</template>
