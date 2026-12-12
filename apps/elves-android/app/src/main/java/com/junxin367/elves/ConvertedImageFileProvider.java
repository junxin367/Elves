package com.junxin367.elves;

import androidx.core.content.FileProvider;

/** 独立的文件提供器与隔离缓存目录，仅用于向 WebView 提供原生转码后的临时图片（UI-013）。 */
public final class ConvertedImageFileProvider extends FileProvider {
    public ConvertedImageFileProvider() {
        super();
    }
}
