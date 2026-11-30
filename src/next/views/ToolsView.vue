<script setup lang="ts">
// "工具": XHR request capture (record, list, select / export, detail) and the auto-captured incompatible requests, driven by the tools route stack (store.ts).
// Same data logic as the classic ToolsTab; the folds, copy buttons and toolbar layout are new.
import { computed, ref, watch } from 'vue';
import { toolsNavigateTo, toolsNavigateToIndex, toolsRoute, toolsStackView, type ToolsRoute } from '../../lib/store';
import {
  captures, clearCaptures, getCaptureById, getSelectedCaptures, isCapturing, isSelectingCaptures, selectAllCaptures,
  selectedCaptureIds, setCaptureSelectionMode, toggleCapture, toggleCaptureSelection, type CapturedXhr,
} from '../../lib/xhr-capture-service';
import {
  incompatCaptures, incompatDroppedCount, isIncompatCaptureOn, clearIncompatCaptures, getIncompatCaptureById,
  setIncompatCapture, type IncompatRecord,
} from '../../lib/incompat-capture-service';
import {
  buildIncompatCaptureExport, buildXhrCaptureExport, getCaptureRequestHeaders, getIncompatExportFilename,
  getXhrCaptureExportFilename, readCaptureQueryParam,
} from '../../lib/xhr-capture-export';
import { clearFollowList, clearFollowLists, followLists } from '../../lib/follow-list-service';
import { buildFollowCsv, followCsvFilename, type FollowList } from '../../lib/follow-list';
import { downloadCsv, downloadJson } from '../tools-download';
import {
  FOLLOW_COPY, FOLLOW_KIND_LABEL, INCOMPAT_COPY, INCOMPAT_REASON_LABEL, TOOLS_COPY, droppedLabel, durationMs, foldHint, formatClock, formatSize, incompatCountLabel,
  followListCountLabel, followUserCountLabel, itemCountLabel, requestCountLabel, statusTone,
} from '../tools-format';
import XmBanner from '../components/XmBanner.vue';
import XmEmpty from '../components/XmEmpty.vue';
import XmFold from '../components/XmFold.vue';
import XmIcon from '../components/XmIcon.vue';
import XmNavBar, { type XmCrumb } from '../components/XmNavBar.vue';
import XmReqRow from '../components/XmReqRow.vue';
import XmSwitch from '../components/XmSwitch.vue';

const route = toolsRoute;

// ---- list ----

const captureList = computed(() => captures.value.slice().reverse());
const total = computed(() => captures.value.length);
const allSelected = computed(() => total.value > 0 && captures.value.every((c) => selectedCaptureIds.has(c.id)));
const downloadError = ref<string | null>(null);

function openXhrCapture(): void {
  toolsNavigateTo({ page: 'xhr-capture' });
}

function onRowSelect(id: string): void {
  if (isSelectingCaptures.value) toggleCaptureSelection(id);
  else toolsNavigateTo({ page: 'xhr-detail', captureId: id });
}

function onClear(): void {
  clearCaptures();
  downloadError.value = null;
}

function toggleSelectionMode(): void {
  setCaptureSelectionMode(!isSelectingCaptures.value);
  downloadError.value = null;
}

function toggleSelectAll(): void {
  if (allSelected.value) selectedCaptureIds.clear();
  else selectAllCaptures();
}

// ---- download ----

function downloadCaptures(items: CapturedXhr[]): void {
  if (items.length === 0) return;
  downloadError.value = null;
  downloadJson(buildXhrCaptureExport(items), getXhrCaptureExportFilename(items), (message) => { downloadError.value = message; });
}

function downloadIncompat(records: IncompatRecord[]): void {
  if (records.length === 0) return;
  downloadError.value = null;
  downloadJson(buildIncompatCaptureExport(records), getIncompatExportFilename(records.length), (message) => { downloadError.value = message; });
}

// ---- incompatible requests ----

const incompatList = computed(() => incompatCaptures.value.slice().reverse());
const incompatTotal = computed(() => incompatCaptures.value.length);

function openIncompat(): void {
  toolsNavigateTo({ page: 'incompat' });
}

function onClearIncompat(): void {
  clearIncompatCaptures();
  downloadError.value = null;
}

// ---- following / followers lists ----

const followTotalUsers = computed(() => followLists.value.reduce((sum, list) => sum + list.users.length, 0));

function openFollowLists(): void {
  toolsNavigateTo({ page: 'follow-lists' });
}

function followWho(list: FollowList): string {
  return list.ownerHandle ? `@${list.ownerHandle}` : `ID ${list.ownerId}`;
}

function downloadFollowList(list: FollowList): void {
  if (list.users.length === 0) return;
  downloadError.value = null;
  downloadCsv(buildFollowCsv(list.users), followCsvFilename(list, new Date()), (message) => { downloadError.value = message; });
}

function onClearFollowLists(): void {
  clearFollowLists();
  downloadError.value = null;
}

// ---- detail ----

const incompatDetail = computed<IncompatRecord | undefined>(() => (
  route.value.page === 'incompat-detail' ? getIncompatCaptureById(route.value.captureId) : undefined
));
const isDetailPage = computed(() => route.value.page === 'xhr-detail' || route.value.page === 'incompat-detail');
const detail = computed<CapturedXhr | undefined>(() => {
  if (route.value.page === 'xhr-detail') return getCaptureById(route.value.captureId);
  return incompatDetail.value?.capture;
});

interface Section {
  title: string;
  text: string;
  hint?: string;
  hintAlways?: boolean;
  open?: boolean;
  json?: boolean;
}

function queryParam(capture: CapturedXhr, name: 'variables' | 'features' | 'fieldToggles'): { text: string; parsed: unknown } | null {
  const value = readCaptureQueryParam(capture, name);
  if (value === undefined) return null;
  return { text: typeof value === 'string' ? value : JSON.stringify(value, null, 2), parsed: value };
}

const sections = computed<Section[]>(() => {
  const cap = detail.value;
  if (!cap) return [];
  const variables = queryParam(cap, 'variables');
  const features = queryParam(cap, 'features');
  const fieldToggles = queryParam(cap, 'fieldToggles');
  const requestHeaders = Object.entries(getCaptureRequestHeaders(cap)).map(([name, value]) => `${name}: ${value}`);
  const responseHeaders = cap.responseHeaders.trim();
  const list: Section[] = [];
  const diagnosis = incompatDetail.value?.diagnosis;
  if (diagnosis) {
    const lines = [`原因：${INCOMPAT_REASON_LABEL[diagnosis.reason]}`, `操作类型：${diagnosis.operationKind}`];
    lines.push(`解析路径：${diagnosis.instructionPath ?? '（未找到）'}`);
    if (diagnosis.graphqlErrorCount > 0) lines.push(`GraphQL errors：${diagnosis.graphqlErrorCount} 条（见响应体）`);
    if (diagnosis.messages.length) lines.push('', ...diagnosis.messages.map((message) => `- ${message}`));
    list.push({ title: '诊断', text: lines.join('\n'), hint: INCOMPAT_REASON_LABEL[diagnosis.reason], open: true });
  }
  list.push(
    { title: '请求 URL', text: cap.url, hint: formatSize(cap.url.length), open: !variables },
  );
  if (variables) list.push({ title: 'Variables', text: variables.text, hint: foldHint(variables.text, variables.parsed), open: true, json: true });
  if (features) list.push({ title: 'Features', text: features.text, hint: foldHint(features.text, features.parsed), json: true });
  if (fieldToggles) list.push({ title: 'Field Toggles', text: fieldToggles.text, hint: foldHint(fieldToggles.text, fieldToggles.parsed), json: true });
  list.push({ title: '请求头', text: requestHeaders.join('\n'), hint: '凭据已隐去', hintAlways: true });
  if (cap.requestBody != null) list.push({ title: '请求体', text: cap.requestBody, hint: formatSize(cap.requestBody.length), json: true });
  list.push({
    title: '响应头',
    text: responseHeaders,
    hint: responseHeaders ? itemCountLabel(responseHeaders.split(/\r?\n/).length) : undefined,
  });
  list.push({ title: '响应体', text: cap.responseBody, hint: formatSize(cap.responseSize), open: true, json: true });
  return list;
});

// ---- navigation ----

function routeLabel(value: ToolsRoute): string {
  switch (value.page) {
    case 'list': return '工具';
    case 'xhr-capture': return TOOLS_COPY.entryTitle;
    case 'incompat': return INCOMPAT_COPY.entryTitle;
    case 'follow-lists': return FOLLOW_COPY.entryTitle;
    case 'xhr-detail':
    case 'incompat-detail': return '详情';
    default: return '';
  }
}

const depth = computed(() => toolsStackView.value.length);
const crumbs = computed<XmCrumb[]>(() => toolsStackView.value.map((entry, index, all) => ({
  label: routeLabel(entry),
  onClick: index < all.length - 1 ? () => toolsNavigateToIndex(index) : undefined,
})));
const back = computed(() => (depth.value > 1 ? () => toolsNavigateToIndex(depth.value - 2) : undefined));

watch(() => route.value.page, () => { downloadError.value = null; });
</script>

<template>
  <div class="xm-view" data-view="tools">
    <!-- Tools list: no navbar -->
    <div v-if="route.page === 'list'" class="xm-body">
      <div
        class="xm-entry"
        role="button"
        tabindex="0"
        data-role="open-xhr"
        :aria-label="`${TOOLS_COPY.entryTitle}，${isCapturing ? `录制中 · ${total}` : requestCountLabel(total)}`"
        @click="openXhrCapture"
        @keydown.enter.prevent="openXhrCapture"
        @keydown.space.prevent="openXhrCapture"
      >
        <div class="xm-entry__icon"><XmIcon name="activity" /></div>
        <div class="xm-entry__main">
          <div class="xm-entry__title">{{ TOOLS_COPY.entryTitle }}</div>
          <div class="xm-entry__desc">{{ TOOLS_COPY.entryDesc }}</div>
        </div>
        <div class="xm-entry__side">
          <template v-if="isCapturing"><span class="xm-rec-dot"></span><span class="xm-num">录制中 · {{ total }}</span></template>
          <template v-else><span class="xm-num">{{ requestCountLabel(total) }}</span><XmIcon name="chev-r" class="xm-ico--sm" /></template>
        </div>
      </div>
      <div
        class="xm-entry"
        role="button"
        tabindex="0"
        data-role="open-incompat"
        :aria-label="`${INCOMPAT_COPY.entryTitle}，${isIncompatCaptureOn ? '已开启' : '已关闭'}，${incompatCountLabel(incompatTotal)}`"
        @click="openIncompat"
        @keydown.enter.prevent="openIncompat"
        @keydown.space.prevent="openIncompat"
      >
        <div class="xm-entry__icon"><XmIcon name="alert" /></div>
        <div class="xm-entry__main">
          <div class="xm-entry__title">{{ INCOMPAT_COPY.entryTitle }}</div>
          <div class="xm-entry__desc">{{ INCOMPAT_COPY.entryDesc }}</div>
        </div>
        <div class="xm-entry__side">
          <template v-if="isIncompatCaptureOn"><span class="xm-rec-dot"></span><span class="xm-num">已开启 · {{ incompatTotal }}</span></template>
          <template v-else>
            <span class="xm-num">{{ incompatTotal > 0 ? incompatCountLabel(incompatTotal) : '已关闭' }}</span><XmIcon name="chev-r" class="xm-ico--sm" />
          </template>
        </div>
      </div>
      <div
        class="xm-entry"
        role="button"
        tabindex="0"
        data-role="open-follow"
        :aria-label="`${FOLLOW_COPY.entryTitle}，${followListCountLabel(followLists.length)}`"
        @click="openFollowLists"
        @keydown.enter.prevent="openFollowLists"
        @keydown.space.prevent="openFollowLists"
      >
        <div class="xm-entry__icon"><XmIcon name="users" /></div>
        <div class="xm-entry__main">
          <div class="xm-entry__title">{{ FOLLOW_COPY.entryTitle }}</div>
          <div class="xm-entry__desc">{{ FOLLOW_COPY.entryDesc }}</div>
        </div>
        <div class="xm-entry__side">
          <span class="xm-num">{{ followLists.length > 0 ? followUserCountLabel(followTotalUsers) : followListCountLabel(0) }}</span><XmIcon name="chev-r" class="xm-ico--sm" />
        </div>
      </div>
    </div>

    <template v-else>
      <XmNavBar :crumbs="crumbs" :back="back" />

      <!-- XHR request list -->
      <template v-if="route.page === 'xhr-capture'">
        <div class="xm-toolbar">
          <button v-if="isCapturing" type="button" class="xm-btn xm-btn--danger" data-role="record" @click="toggleCapture()">
            <XmIcon name="stop" class="xm-ico--sm" />停止录制
          </button>
          <button v-else type="button" class="xm-btn xm-btn--primary" data-role="record" @click="toggleCapture()">
            <XmIcon name="record" class="xm-ico--sm" />开始录制
          </button>
          <button type="button" class="xm-btn xm-btn--ghost" data-role="clear" :disabled="total === 0" @click="onClear">
            <XmIcon name="trash" class="xm-ico--sm" />清空
          </button>
          <span class="xm-toolbar__spacer"></span>
          <span class="xm-toolbar__meta" data-role="count"><span v-if="isCapturing" class="xm-rec-dot"></span> {{ requestCountLabel(total) }}</span>
        </div>

        <div class="xm-body">
          <XmEmpty
            v-if="captureList.length === 0"
            icon="activity"
            :title="isCapturing ? TOOLS_COPY.emptyRecording : TOOLS_COPY.emptyIdle"
          />
          <XmReqRow
            v-for="cap in captureList"
            :key="cap.id"
            :capture="cap"
            :selecting="isSelectingCaptures"
            :selected="selectedCaptureIds.has(cap.id)"
            @select="onRowSelect(cap.id)"
          />
        </div>

        <XmBanner
          v-if="downloadError"
          class="xm-banner--dock"
          tone="danger"
          title="下载失败"
          :text="downloadError"
          @close="downloadError = null"
        />
        <div v-if="isSelectingCaptures" class="xm-footer" data-role="select-footer">
          <button type="button" class="xm-iconbtn" title="退出选择" aria-label="退出选择" @click="toggleSelectionMode"><XmIcon name="x" /></button>
          <div class="xm-footer__meta"><span>已选 <strong class="xm-num">{{ selectedCaptureIds.size }}</strong> / {{ total }}</span></div>
          <button type="button" class="xm-btn xm-btn--ghost" :disabled="total === 0" @click="toggleSelectAll">{{ allSelected ? '取消全选' : '全选' }}</button>
          <button
            type="button" class="xm-btn xm-btn--primary" data-role="download" :disabled="selectedCaptureIds.size === 0"
            @click="downloadCaptures(getSelectedCaptures())"
          >
            <XmIcon name="download" class="xm-ico--sm" />下载 {{ selectedCaptureIds.size }} 项
          </button>
        </div>
        <div v-else class="xm-footer" data-role="list-footer">
          <div class="xm-footer__meta"><span class="xm-ellip">点击请求查看详情</span></div>
          <button type="button" class="xm-btn" data-role="select-mode" :disabled="total === 0" @click="toggleSelectionMode">
            <XmIcon name="check" class="xm-ico--sm" />选择导出
          </button>
        </div>
      </template>

      <!-- Incompatible requests list -->
      <template v-else-if="route.page === 'incompat'">
        <div class="xm-toolbar">
          <span class="xm-toolbar__switch">
            <XmSwitch :model-value="isIncompatCaptureOn" :label="INCOMPAT_COPY.switchLabel" data-role="incompat-switch" @update:model-value="setIncompatCapture" />
            <span @click="setIncompatCapture(!isIncompatCaptureOn)">{{ INCOMPAT_COPY.switchLabel }}</span>
          </span>
          <button type="button" class="xm-btn xm-btn--ghost" data-role="clear" :disabled="incompatTotal === 0" @click="onClearIncompat">
            <XmIcon name="trash" class="xm-ico--sm" />清空
          </button>
          <span class="xm-toolbar__spacer"></span>
          <span class="xm-toolbar__meta" data-role="count"><span v-if="isIncompatCaptureOn" class="xm-rec-dot"></span> {{ incompatCountLabel(incompatTotal) }}</span>
        </div>

        <div class="xm-body">
          <XmBanner
            v-if="incompatDroppedCount > 0"
            tone="warn"
            :title="droppedLabel(incompatDroppedCount)"
            text="记录数或内存占用超出上限，请及时下载。"
            :dismissible="false"
            data-role="dropped"
          />
          <XmEmpty
            v-if="incompatList.length === 0"
            icon="alert"
            :title="isIncompatCaptureOn ? INCOMPAT_COPY.emptyOn : INCOMPAT_COPY.emptyOff"
          />
          <XmReqRow
            v-for="item in incompatList"
            :key="item.capture.id"
            :capture="item.capture"
            :tag="INCOMPAT_REASON_LABEL[item.diagnosis.reason]"
            @select="toolsNavigateTo({ page: 'incompat-detail', captureId: item.capture.id })"
          />
        </div>

        <XmBanner
          v-if="downloadError"
          class="xm-banner--dock"
          tone="danger"
          title="下载失败"
          :text="downloadError"
          @close="downloadError = null"
        />
        <div class="xm-footer" data-role="list-footer">
          <div class="xm-footer__meta"><span class="xm-ellip">{{ INCOMPAT_COPY.memoryNote }}</span></div>
          <button
            type="button" class="xm-btn xm-btn--primary" data-role="download" :disabled="incompatTotal === 0"
            @click="downloadIncompat(incompatCaptures)"
          >
            <XmIcon name="download" class="xm-ico--sm" />下载全部 {{ incompatTotal }} 项
          </button>
        </div>
      </template>

      <!-- Following / followers lists -->
      <template v-else-if="route.page === 'follow-lists'">
        <div class="xm-toolbar">
          <button type="button" class="xm-btn xm-btn--ghost" data-role="clear" :disabled="followLists.length === 0" @click="onClearFollowLists">
            <XmIcon name="trash" class="xm-ico--sm" />清空
          </button>
          <span class="xm-toolbar__spacer"></span>
          <span class="xm-toolbar__meta" data-role="count">{{ followListCountLabel(followLists.length) }}</span>
        </div>

        <div class="xm-body">
          <XmEmpty v-if="followLists.length === 0" icon="users" :title="FOLLOW_COPY.empty" :hint="FOLLOW_COPY.emptyHint" />
          <div v-for="list in followLists" :key="list.key" class="xm-flist" :data-follow="list.key">
            <div class="xm-flist__main">
              <div class="xm-flist__head">
                <span class="xm-flist__who" :title="followWho(list)">{{ followWho(list) }}</span>
                <span class="xm-chip" data-role="kind">{{ FOLLOW_KIND_LABEL[list.kind] }}</span>
              </div>
              <div class="xm-flist__meta" :class="{ 'xm-flist__meta--done': list.reachedEnd }" data-role="status">
                <span class="xm-num">{{ followUserCountLabel(list.users.length) }}</span> · {{ list.reachedEnd ? FOLLOW_COPY.reachedEnd : FOLLOW_COPY.scrollMore }}
              </div>
            </div>
            <div class="xm-flist__actions">
              <button type="button" class="xm-btn xm-btn--primary xm-btn--sm" data-role="download" :disabled="list.users.length === 0" @click="downloadFollowList(list)">
                <XmIcon name="download" class="xm-ico--sm" />CSV
              </button>
              <button type="button" class="xm-iconbtn xm-iconbtn--sm" data-role="clear-one" title="清除此列表" aria-label="清除此列表" @click="clearFollowList(list.key)">
                <XmIcon name="trash" class="xm-ico--sm" />
              </button>
            </div>
          </div>
        </div>

        <XmBanner
          v-if="downloadError"
          class="xm-banner--dock"
          tone="danger"
          title="下载失败"
          :text="downloadError"
          @close="downloadError = null"
        />
        <div class="xm-footer" data-role="list-footer">
          <div class="xm-footer__meta"><span class="xm-ellip">{{ FOLLOW_COPY.memoryNote }}</span></div>
        </div>
      </template>

      <!-- Request detail (manual capture or incompatible request) -->
      <template v-else-if="isDetailPage">
        <div class="xm-body">
          <XmEmpty v-if="!detail" icon="activity" :title="TOOLS_COPY.notFound" />
          <template v-else>
            <div class="xm-reqhead">
              <div class="xm-reqhead__title">
                <span :title="detail.operationName">{{ detail.operationName }}</span>
                <span class="xm-code" :class="`xm-code--${statusTone(detail.status)}`">{{ detail.status }}{{ detail.statusText ? ` ${detail.statusText}` : '' }}</span>
              </div>
              <dl class="xm-kvgrid">
                <dt>GraphQL ID</dt><dd>{{ detail.graphqlId }}</dd>
                <dt>方法</dt><dd>{{ detail.method }}</dd>
                <dt>大小</dt><dd>{{ formatSize(detail.responseSize) }}</dd>
                <dt>完成时间</dt><dd>{{ formatClock(detail.timestamp) }} · {{ durationMs(detail) }} ms</dd>
                <dt>页面</dt><dd>{{ detail.pageUrl || '（未知）' }}</dd>
              </dl>
            </div>
            <XmFold
              v-for="section in sections"
              :key="`${detail.id}:${section.title}`"
              :title="section.title"
              :text="section.text"
              :hint="section.hint"
              :hint-always="section.hintAlways"
              :open="section.open"
              :json="section.json"
            />
          </template>
        </div>

        <XmBanner
          v-if="downloadError"
          class="xm-banner--dock"
          tone="danger"
          title="下载失败"
          :text="downloadError"
          @close="downloadError = null"
        />
        <div v-if="detail" class="xm-footer" data-role="detail-footer">
          <div class="xm-footer__meta"><span class="xm-ellip">导出包含页面 URL、请求与响应</span></div>
          <button type="button" class="xm-btn xm-btn--primary" data-role="download" @click="incompatDetail ? downloadIncompat([incompatDetail]) : downloadCaptures([detail])">
            <XmIcon name="download" class="xm-ico--sm" />下载 JSON
          </button>
        </div>
      </template>
    </template>
  </div>
</template>

<style scoped>
.xm-ellip { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
</style>
