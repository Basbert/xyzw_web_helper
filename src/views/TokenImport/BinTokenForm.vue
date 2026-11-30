<template>
  <!-- 手动输入表单 -->
  <NForm
    :model="importForm"
    label-placement="top"
    size="large"
    :show-label="true"
  >
    <NFormItem label="bin文件" :show-label="true">
      <n-upload
        multiple
        accept=".bin,.dmp"
        :show-file-list="false"
        @before-upload="handleBeforeUpload"
      >
        <n-upload-dragger>
          <div style="padding: 8px 0">
            <span>点击或拖拽 .bin / .dmp 文件到此处</span>
          </div>
        </n-upload-dragger>
      </n-upload>
    </NFormItem>

    <NFormItem label="角色命名格式" :show-label="true">
      <NInput
        v-model:value="importForm.nameTemplate"
        placeholder="{name}-{index}-{id}"
      />
      <template #feedback>
        支持变量: {name}角色名, {id}角色ID, {index}角色序号, {server}区服
      </template>
    </NFormItem>

    <ServerRoleList
      :data="serverListData"
      max-height="50vh"
      @add="addSelectedRole"
      @download="handleDownload"
    />

    <n-list bordered>
      <n-list-item v-for="(role, roleIndex) in roleList" :key="roleIndex">
        <div
          style="
            display: flex;
            justify-content: space-between;
            align-items: center;
            width: 100%;
          "
        >
          <div>
            <strong>角色名称:</strong> {{ role.name || "未命名角色" }}<br />
            <strong>Token:</strong>
            <span style="word-break: break-all">{{ role.token }}</span
            ><br />
            <strong>服务器:</strong> {{ role.server || "未指定" }}<br />
            <strong>角色序号:</strong> {{ role.roleIndex }}
          </div>
          <NButton
            type="error"
            size="small"
            :disabled="isImporting"
            @click="removeRole(roleIndex)"
          >
            删除
          </NButton>
        </div>
      </n-list-item>
    </n-list>

    <div class="form-actions">
      <NButton
        type="primary"
        size="large"
        block
        :loading="isImporting"
        :disabled="isImporting || pendingAddCount > 0"
        @click="handleImport"
      >
        <template #icon>
          <NIcon>
            <CloudUpload />
          </NIcon>
        </template>
        添加Token
      </NButton>

      <NButton v-if="tokenStore.hasTokens" size="large" block @click="cancel">
        取消
      </NButton>
    </div>
  </NForm>
</template>

<script lang="ts" setup>
import type { GameRoleVerification } from "@/stores/tokenStore";
import { CloudUpload } from "@vicons/ionicons5";
import { NButton, NForm, NFormItem, NIcon, NInput, useMessage } from "naive-ui";

import PQueue from "p-queue";

import { reactive, ref } from "vue";
import useIndexedDB from "@/hooks/useIndexedDB";
import { useTokenStore } from "@/stores/tokenStore";
import {
  buildRoleBin,
  downloadBinFile,
  getBinPayload,
  getRoleBinFileName,
} from "@/utils/binFile";
import { getServerList, getTokenId } from "@/utils/token";
import {
  formatUpsertImportMessage,
  pruneSucceededImportRoles,
  upsertImportedRoleTokens,
} from "@/utils/tokenImportUpsert";

const $emit = defineEmits(["cancel", "ok"]);

const {
  storeArrayBuffer,
  storeArrayBufferIfMissing,
  storeArrayBufferIfUnchanged,
  getArrayBuffer,
  getArrayBufferRecord,
  deleteArrayBuffer,
  deleteArrayBufferIfUnchanged,
} = useIndexedDB();

const cancel = () => {
  roleList.value = [];
  $emit("cancel");
};

const removeRole = (index: number) => {
  if (isImporting.value) return;
  roleList.value.splice(index, 1);
};

const tokenStore = useTokenStore();
const message = useMessage();
const isImporting = ref(false);
const pendingAddCount = ref(0);
const importForm = reactive({
  name: "",
  server: "",
  wsUrl: "",
  importMethod: "",
  nameTemplate: "{name}-{index}-{id}",
});
const roleList = ref<
  Array<{
    id: string;
    name: string;
    roleId: string;
    token: string;
    verifiedRole?: GameRoleVerification;
    server: string;
    roleIndex?: number;
    wsUrl: string;
    importMethod: string;
  }>
>([]);
const serverListData = ref<any[]>([]);
const currentBinData = ref<ArrayBuffer | null>(null);
const binDecodedResult = ref("");
const originalBinData = ref<any>(null);

const tQueue = new PQueue({ concurrency: 1, interval: 1000 });

const handleDownload = (roleInfo: any) => {
  if (!originalBinData.value) {
    message.error("Bin数据丢失，请重新上传");
    return;
  }
  try {
    const newBinBuffer = buildRoleBin(originalBinData.value, roleInfo.serverId);
    const fileName = getRoleBinFileName(roleInfo);
    downloadBinFile(fileName, newBinBuffer);
    message.success(`已开始下载: ${fileName}`);
  } catch (e: any) {
    console.error("下载失败", e);
    message.error(`下载失败: ${e.message}`);
  }
};

const addSelectedRole = async (roleInfo: any) => {
  if (isImporting.value) return;
  if (!originalBinData.value) {
    message.error("Bin数据丢失，请重新上传");
    return;
  }

  pendingAddCount.value += 1;
  try {
    const source = originalBinData.value;
    const newBinBuffer = buildRoleBin(source, roleInfo.serverId);
    const tokenId = getTokenId(newBinBuffer);
    const login = await tokenStore.loginSelectedGameRole(
      newBinBuffer,
      roleInfo.roleId,
    );
    if (source !== originalBinData.value) return;
    const roleName = roleInfo.name || `角色_${roleInfo.roleId}`;

    // 刷新indexDB数据库token数据 (保存原始bin)
    const saved = await storeArrayBuffer(tokenId, newBinBuffer);
    if (!saved) {
      throw new Error("保存BIN数据到IndexedDB失败，请检查浏览器存储空间或权限");
    }

    let sid = Number(roleInfo.serverId);
    let roleIndex = 0;
    if (sid >= 2000000) {
      roleIndex = 2;
      sid -= 2000000;
    } else if (sid >= 1000000) {
      roleIndex = 1;
      sid -= 1000000;
    }
    const serverNum = sid - 27;

    const template = importForm.nameTemplate || "{name}-{index}-{id}";
    const finalName = template
      .replace(/\{name\}/g, () => roleName)
      .replace(/\{index\}/g, () => String(roleIndex))
      .replace(/\{id\}/g, () => String(roleInfo.roleId))
      .replace(/\{server\}/g, () => `${String(serverNum)}服`);

    // 检查是否已存在相同配置 (根据角色名称和roleId)
    const exists = roleList.value.some(
      (r) => r.roleId === roleInfo.roleId && r.name === finalName,
    );

    if (exists) {
      message.warning(`角色 ${finalName} 已在待添加列表中`);
      return;
    }

    roleList.value.push({
      id: tokenId,
      roleId: roleInfo.roleId,
      ...login,
      name: finalName,
      server: `${String(serverNum)}服`,
      roleIndex,
      wsUrl: importForm.wsUrl || "",
      importMethod: "bin",
    });

    message.success(`已添加角色: ${finalName}`);
  } catch (e: any) {
    console.error("添加角色失败", e);
    message.error(`添加角色失败: ${e.message}`);
  } finally {
    pendingAddCount.value = Math.max(0, pendingAddCount.value - 1);
  }
};

const handleBeforeUpload = (data: { file: { file?: File | null } }) => {
  if (isImporting.value) return false;
  if (data.file.file) {
    uploadBin(data.file.file);
  }
  return false;
};

const uploadBin = (binFile: File) => {
  tQueue.add(async () => {
    const reader = new FileReader();
    reader.onload = async (e) => {
      const userToken = e.target?.result as ArrayBuffer;
      currentBinData.value = userToken;

      // 获取服务器角色列表
      try {
        const listStr = await getServerList(userToken);
        const parsedList = JSON.parse(listStr);
        // 转换为数组
        if (parsedList && typeof parsedList === "object") {
          serverListData.value = Object.values(parsedList).sort(
            (a: any, b: any) => b.power - a.power,
          );
        } else {
          serverListData.value = [];
        }
        message.success("获取服务器角色列表成功，请选择角色添加");
      } catch (err) {
        console.error("Failed to get server list", err);
        message.warning("获取服务器角色列表失败，请检查文件是否正确");
        serverListData.value = [];
      }

      // 尝试解析 bin 文件内容
      try {
        const binData = getBinPayload(userToken);

        binDecodedResult.value = JSON.stringify(binData, null, 2);
        originalBinData.value = binData;
      } catch (err: any) {
        originalBinData.value = null;
        console.error("Bin文件解析失败", err);
        binDecodedResult.value = `Bin文件解析失败: ${err.message || err}`;
      }
    };
    reader.onerror = () => {
      message.error("读取文件失败，请重试");
    };
    reader.readAsArrayBuffer(binFile);
  });
  return false; // 阻止自动上传
};

const handleImport = async () => {
  if (isImporting.value) return;
  if (pendingAddCount.value > 0) {
    message.info("仍有角色正在准备中，请稍后再提交");
    return;
  }
  if (roleList.value.length === 0) {
    message.error("请先上传bin文件！");
    return;
  }
  const rolesToImport = [...roleList.value];
  isImporting.value = true;
  try {
    const result = await upsertImportedRoleTokens({
      roles: rolesToImport,
      tokenStore,
      getArrayBuffer,
      getArrayBufferRecord,
      storeArrayBuffer,
      storeArrayBufferIfMissing,
      storeArrayBufferIfUnchanged,
      deleteArrayBuffer,
      deleteArrayBufferIfUnchanged,
      allowPartial: true,
    });
    roleList.value = pruneSucceededImportRoles(
      roleList.value,
      rolesToImport,
      result.succeededIndices,
    );
    if (result.failedRoles.length > 0) {
      const firstError =
        result.failedRoles[0]?.error?.message || "导入失败，请重试";
      const succeededTotal = result.addedCount + result.updatedCount;
      message.error(
        succeededTotal > 0
          ? `已导入 ${succeededTotal} 个角色，仍有 ${result.failedRoles.length} 个失败：${firstError}`
          : firstError,
      );
      return;
    }
    if (roleList.value.length > 0) {
      message.success(
        `${formatUpsertImportMessage(result)}，待添加列表中仍有 ${roleList.value.length} 个角色未导入`,
      );
      return;
    }
    message.success(formatUpsertImportMessage(result));
    $emit("ok");
  } catch (error: any) {
    console.error("导入角色失败", error);
    message.error(error?.message || "导入失败，请重试");
  } finally {
    isImporting.value = false;
  }
};
</script>

<style scoped lang="scss">
.optional-fields {
  display: flex;
  gap: 16px;
  flex-wrap: wrap;

  n-form-item {
    flex: 1;
    min-width: 200px;
  }
}

.form-actions {
  margin-top: 24px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.dropzone-content {
  width: 100%;
  border: 1px dashed #fcc;
  border-radius: 8px;
  text-align: center;
  color: #888;
  padding: 40px 20px;
  font-size: 12px;
}
</style>

<route lang="json">
{
  "name": "/TokenImport/bin",
  "path": "/TokenImport/bin"
}
</route>
