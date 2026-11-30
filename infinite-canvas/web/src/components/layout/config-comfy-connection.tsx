import { App, Button, Form, Input, Radio, Switch, Tag } from "antd";
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, Save, ShieldAlert, XCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import type { Capabilities, ConnectionConfig, ConnectionMode } from "@/lib/comfy-connection";
import { describeOverseasSwitch } from "@/lib/resource-install";
import { connectionModeLabels, describeConnectionChanged, isModeDisabledReason, summarizeCapabilities } from "@/lib/comfy-connection";
import { fetchComfyConnection, saveComfyConnection } from "@/services/api/comfy-connection";

// 三层能力对应的图标：可用 / 不可用 / 不知道（还没读到）。
function LayerIcon({ available }: { available: boolean }) {
    return available ? <CheckCircle2 className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" /> : <XCircle className="size-4 shrink-0 text-stone-400 dark:text-stone-500" />;
}

export function ConfigComfyConnection() {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const [form] = Form.useForm<ConnectionConfig>();
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [loadError, setLoadError] = useState("");
    const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
    const [reachable, setReachable] = useState<boolean | undefined>(undefined);
    const [savedConfig, setSavedConfig] = useState<ConnectionConfig | null>(null);

    const apply = (payload: { connection: ConnectionConfig; capabilities: Capabilities; reachable: boolean }) => {
        form.setFieldsValue(payload.connection);
        setCapabilities(payload.capabilities);
        setReachable(payload.reachable);
        setSavedConfig(payload.connection);
    };

    const load = async (quiet = false) => {
        if (!quiet) setLoading(true);
        try {
            apply(await fetchComfyConnection());
            setLoadError("");
        } catch (error) {
            setLoadError(error instanceof Error ? error.message : String(error));
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        void load();
        // 只在打开这个 tab 时读一次；之后靠保存与手动刷新。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const save = async () => {
        const values = form.getFieldsValue();
        setSaving(true);
        try {
            // allowOverseas 与连接配置同源（data/comfy-connection.json），也在这个 tab
            // 上暴露：它管的是「下载源要不要并入国外」，用户找它的地方就是设置页。
            // mpsMemoryRatio 仍归资源中心那几张工单，不在这里顺手覆盖。
            const payload = await saveComfyConnection({
                mode: values.mode,
                url: String(values.url || "").trim(),
                token: String(values.token || "").trim(),
                comfyDir: String(values.comfyDir || "").trim(),
                allowOverseas: values.allowOverseas === true,
            });
            const changed = describeConnectionChanged(savedConfig || {}, payload.connection);
            apply(payload);
            message.success(t(changed.messageKey));
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
        } finally {
            setSaving(false);
        }
    };

    const summary = capabilities ? summarizeCapabilities(capabilities, { reachable }) : null;
    // 提示文案是静态的（开关的「语义」不随值改变），所以直接用键，不读表单值。
    const overseasHintKey = describeOverseasSwitch(false).hintKey;
    const modeHintKey = (mode: ConnectionMode) => `config.comfyConnection.modes.${mode}.hint`;

    if (loading) {
        return (
            <div className="flex items-center justify-center gap-2 rounded-xl border border-dashed border-stone-200 p-8 text-sm text-stone-500 dark:border-stone-800 dark:text-stone-400">
                <Loader2 className="size-4 animate-spin" />
                {t("config.comfyConnection.loading")}
            </div>
        );
    }

    return (
        <div className="space-y-4">
            {loadError ? (
                <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-300">{loadError}</div>
            ) : null}

            <Form form={form} layout="vertical" requiredMark={false} className="space-y-1">
                <Form.Item label={t("config.comfyConnection.modeLabel")} className="mb-4">
                    <Form.Item name="mode" noStyle>
                        <Radio.Group className="flex flex-col gap-2">
                            {connectionModeLabels().map((mode) => {
                                const disabled = Boolean(isModeDisabledReason(mode, capabilities));
                                return (
                                    <Radio key={mode} value={mode} disabled={disabled}>
                                        <span className="text-sm font-medium">{t(`config.comfyConnection.modes.${mode}.label`)}</span>
                                        <span className="ml-2 text-xs text-stone-500 dark:text-stone-400">{t(modeHintKey(mode))}</span>
                                    </Radio>
                                );
                            })}
                        </Radio.Group>
                    </Form.Item>
                </Form.Item>

                <Form.Item name="url" label={t("config.comfyConnection.urlLabel")} rules={[{ required: true, message: t("config.comfyConnection.urlRequired") }]} extra={t("config.comfyConnection.urlHint")}>
                    <Input placeholder="http://127.0.0.1:8188" allowClear />
                </Form.Item>

                <div className="grid gap-4 md:grid-cols-2">
                    <Form.Item name="comfyDir" label={t("config.comfyConnection.comfyDirLabel")} extra={t("config.comfyConnection.comfyDirHint")}>
                        <Input placeholder={t("config.comfyConnection.comfyDirPlaceholder")} allowClear />
                    </Form.Item>
                    <Form.Item name="token" label={t("config.comfyConnection.tokenLabel")} extra={t("config.comfyConnection.tokenHint")}>
                        <Input.Password placeholder={t("config.comfyConnection.tokenPlaceholder")} autoComplete="off" />
                    </Form.Item>
                </div>

                {/* 国外源开关。默认关 = 只走国内源；打开是把国外源作为**兜底**
                    追加到候选末尾，不是替换国内源。文案必须说清这一点，
                    否则用户会以为打开它就改走国外。 */}
                <Form.Item name="allowOverseas" label={t("config.comfyConnection.allowOverseasLabel")} extra={t(overseasHintKey)} valuePropName="checked" className="mb-4">
                    <Switch checkedChildren={t("config.comfyConnection.allowOverseasOn")} unCheckedChildren={t("config.comfyConnection.allowOverseasOff")} />
                </Form.Item>

                <div className="flex flex-wrap items-center gap-2">
                    <Button type="primary" icon={<Save className="size-4" />} loading={saving} onClick={() => void save()}>
                        {t("config.comfyConnection.save")}
                    </Button>
                    <Button icon={<RefreshCw className="size-4" />} loading={loading} onClick={() => void load(true)}>
                        {t("config.comfyConnection.refresh")}
                    </Button>
                    {reachable === true ? (
                        <Tag color="green" className="!mr-0">
                            {t("config.comfyConnection.reachable")}
                        </Tag>
                    ) : reachable === false ? (
                        <Tag color="orange" className="!mr-0">
                            {t("config.comfyConnection.unreachable")}
                        </Tag>
                    ) : null}
                </div>
            </Form>

            {summary ? (
                <div className="rounded-xl border border-stone-200 bg-stone-50/70 p-3 dark:border-stone-800 dark:bg-white/[.03]">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="text-sm font-semibold">{t("config.comfyConnection.capabilitiesTitle")}</div>
                        <Tag color={summary.blockedCount === 0 ? "green" : "orange"} className="!mr-0">
                            {t(summary.headlineKey)}
                        </Tag>
                    </div>
                    <div className="mt-1 text-xs text-stone-500 dark:text-stone-400">{t("config.comfyConnection.capabilitiesHint")}</div>

                    <div className="mt-3 space-y-2">
                        {summary.rows.map((row) => (
                            <div key={row.layer} className="rounded-lg border border-stone-200 bg-white px-3 py-2 dark:border-stone-800 dark:bg-stone-950/40">
                                <div className="flex items-center gap-2">
                                    <LayerIcon available={row.available} />
                                    <span className="text-xs font-medium">{t(row.labelKey)}</span>
                                    <span className={`text-[11px] ${row.available ? "text-emerald-600 dark:text-emerald-400" : "text-stone-500 dark:text-stone-400"}`}>
                                        {row.available ? t("config.comfyConnection.layerAvailable") : t("config.comfyConnection.layerBlocked")}
                                    </span>
                                </div>
                                {/* 不可用的层必须写明原因，不能只灰掉。 */}
                                {!row.available ? (
                                    <div className="mt-1 pl-6 text-[11px] leading-4 text-stone-600 dark:text-stone-300">
                                        {row.reasonMissing ? t("config.comfyConnection.reasonMissing") : row.reason}
                                    </div>
                                ) : null}
                            </div>
                        ))}
                    </div>

                    {summary.degraded ? (
                        <div className="mt-3 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-4 text-amber-700 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-300">
                            <ShieldAlert className="mt-0.5 size-3.5 shrink-0" />
                            <div>
                                <div className="font-medium">{t("config.comfyConnection.degradedTitle")}</div>
                                {summary.notes.map((note, index) => (
                                    <div key={index}>{note}</div>
                                ))}
                            </div>
                        </div>
                    ) : null}

                    <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-stone-500 dark:text-stone-400">
                        <span>
                            {t("config.comfyConnection.ownership")}：
                            {summary.notes.length || capabilities?.ownership?.ownedProcess
                                ? t("config.comfyConnection.ownershipOwned")
                                : t("config.comfyConnection.ownershipNotOwned")}
                        </span>
                        {capabilities?.ownership?.pid ? <span>PID {capabilities.ownership.pid}</span> : null}
                        {capabilities?.localRoot ? <span className="break-all">{t("config.comfyConnection.localRoot")}：{capabilities.localRoot}</span> : null}
                    </div>
                </div>
            ) : null}

            {reachable === false ? (
                <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-4 text-amber-700 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-300">
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                    {t("config.comfyConnection.unreachable")}
                </div>
            ) : null}
        </div>
    );
}
