package com.nobu1999.fgobond;

import android.os.Bundle;
import android.util.Log;
import android.view.ViewGroup;
import android.view.ViewParent;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebView;
import android.widget.Toast;

import androidx.activity.OnBackPressedCallback;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // 注册自定义插件：把 Python 计算引擎暴露给界面（window.fgo.calculate 最终落到它）
        // 计算引擎是网页层里的 TypeScript Worker，原生侧不注册任何引擎插件
        super.onCreate(savedInstanceState);   // WebView 在这之后才存在

        // 长按要留给界面做「自己的菜单 + 滑动批量选择」，所以关掉 WebView 自带的长按菜单
        // （保存图片 / 复制 / 全选 那个原生弹窗 —— JS 拦不住它，只能在宿主里关）。
        // 只用最小的两层；真机上如果仍然弹，再启用下面注释掉的第三层。
        WebView webView = getBridge().getWebView();
        if (webView != null) {
            webView.setLongClickable(false);
            webView.setOnCreateContextMenuListener((menu, v, menuInfo) -> {
                // 不放任何菜单项 = 不弹菜单
            });
            // 第三层（兜底）：直接吃掉长按。
            // 代价：输入框里「长按选中文字 / 粘贴」也会一起失效，所以先别开。
            // webView.setOnLongClickListener(v -> true);
        }

        // WebView 渲染进程被系统终止（最常见是计算占用内存过多）时，Capacitor 默认返回 false，
        // 系统会连 App 一起结束。返回 true 表示自己处理：丢掉坏掉的 WebView 并重建界面；
        // 存档/设置都在 localStorage 与数据文件里，不受影响。
        // 注意：计算 Worker 和界面在同一个渲染进程里，这一步只能把「闪退」变成「自动重新载入」，
        // 保不住当时那次计算。
        if (getBridge() != null) {
            getBridge().addWebViewListener(new WebViewListener() {
                @Override
                public boolean onRenderProcessGone(WebView webView, RenderProcessGoneDetail detail) {
                    boolean crashed = detail != null && detail.didCrash();
                    Log.w("FGOBond", "WebView 渲染进程终止 didCrash=" + crashed + "，重建界面");
                    try {
                        ViewParent parent = webView.getParent();
                        if (parent instanceof ViewGroup) ((ViewGroup) parent).removeView(webView);
                        webView.destroy();
                    } catch (Throwable t) {
                        Log.w("FGOBond", "清理旧 WebView 失败：" + t);
                    }
                    Toast.makeText(
                        MainActivity.this,
                        crashed
                            ? "页面异常，已重新载入界面（存档与设置不受影响）"
                            : "页面被系统回收（多为内存不足），已重新载入界面（存档与设置不受影响）",
                        Toast.LENGTH_LONG
                    ).show();
                    recreate();
                    return true;
                }
            });
        }

        // 系统返回键 / 手势：先交给页面试着关闭当前弹层；页面没有可关的（返回 false）才退出应用。
        // 用 OnBackPressedDispatcher 是为了兼容 Android 13+ 的预测性返回与 targetSdk 36。
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView wv = getBridge() != null ? getBridge().getWebView() : null;
                if (wv == null) {
                    setEnabled(false);
                    getOnBackPressedDispatcher().onBackPressed();
                    return;
                }
                wv.evaluateJavascript(
                    "(function(){try{return !!(window.__fgoHandleAndroidBack && window.__fgoHandleAndroidBack());}catch(e){return false;}})()",
                    value -> {
                        if ("true".equals(value)) return;
                        // 页面处理不了 → 交回给系统退出（回调临时关掉，避免自己递归进入）
                        setEnabled(false);
                        getOnBackPressedDispatcher().onBackPressed();
                        setEnabled(true);
                    }
                );
            }
        });
    }
}
