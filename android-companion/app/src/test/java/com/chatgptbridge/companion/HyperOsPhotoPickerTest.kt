package com.chatgptbridge.companion

import java.time.Instant
import java.time.ZoneId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class HyperOsPhotoPickerTest {
    private val zone = ZoneId.of("Asia/Shanghai")
    private val picker = HyperOsPhotoPicker.PACKAGE
    private val stageStart = millis("2026-11-29T00:41:34.950+08:00")
    private val staged = listOf(millis("2026-11-29T00:41:34.970+08:00"), millis("2026-11-29T00:41:35.140+08:00"))

    @Test
    fun parsesObservedChineseLabelsIncludingSingleDigitSeconds() {
        assertEquals(millis("2026-11-29T00:41:35+08:00"), HyperOsPhotoPicker.timestamp("照片，2026年11月29日 0:41:35", zone))
        assertEquals(millis("2026-11-28T22:54:05+08:00"), HyperOsPhotoPicker.timestamp("照片，2026年11月28日 22:54:5", zone))
        assertNull(HyperOsPhotoPicker.timestamp("照片，2026年11月31日 0:41:35", zone))
        assertNull(HyperOsPhotoPicker.timestamp("相机", zone))
    }

    @Test
    fun parsesIsoAndLocalizedEnglishDateTimes() {
        val expected = millis("2026-11-29T00:41:35+08:00")
        assertEquals(expected, HyperOsPhotoPicker.timestamp("2026-11-28T16:41:35Z", zone))
        assertEquals(expected, HyperOsPhotoPicker.timestamp("2026-11-29 00:41:35", zone))
        assertEquals(expected, HyperOsPhotoPicker.timestamp("Photo, November 29, 2026, 12:41:35 AM", zone))
    }

    @Test
    fun picksOnlyTopCheckboxesAndRequiresTheSameBatchCheckedBeforeConfirm() {
        val nodes = tiles("照片，2026年11月29日 0:41:35", "照片，2026年11月29日 0:41:34", "照片，2026年11月28日 22:54:5")
        assertEquals(listOf(2, 4), HyperOsPhotoPicker.batchCheckboxes(nodes, stageStart, staged, zone))
        assertNull(HyperOsPhotoPicker.batchCheckboxes(nodes, stageStart, staged, zone, selected = true))
        val checked = nodes.mapIndexed { i, node -> if (i in setOf(2, 4)) node.copy(checked = true) else node }
        assertEquals(listOf(2, 4), HyperOsPhotoPicker.batchCheckboxes(checked, stageStart, staged, zone, selected = true))
        assertNull(HyperOsPhotoPicker.batchCheckboxes(checked, stageStart, staged, zone))
        assertNull(HyperOsPhotoPicker.batchCheckboxes(
            checked.mapIndexed { i, node -> if (i == 6) node.copy(checked = true) else node },
            stageStart, staged, zone, selected = true,
        ))
    }

    @Test
    fun staleOrAmbiguousPrivatePhotosNeverFillMissingStagedSlots() {
        assertNull(HyperOsPhotoPicker.batchCheckboxes(
            tiles("照片，2026年11月29日 0:41:35", "照片，2026年11月28日 22:54:5"), stageStart, staged, zone,
        ))
        assertNull(HyperOsPhotoPicker.batchCheckboxes(
            tiles("照片，2026年11月29日 0:41:35", "照片，2026年11月29日 0:41:33"), stageStart, staged, zone,
        ))
        assertNull(HyperOsPhotoPicker.batchCheckboxes(
            tiles("照片，2026年11月29日 0:41:35", "照片，2026年11月29日 0:41:34", "照片，2026年11月29日 0:41:34"),
            stageStart, staged, zone,
        ))
        assertNull(HyperOsPhotoPicker.batchCheckboxes(
            tiles("照片，2026年11月29日 0:41:35"), stageStart, staged, zone,
        ))
    }

    @Test
    fun confirmUsesPickerResourceIdOrChineseButtonLabel() {
        val button = UiNode(text = "确认", clickable = true, packageName = picker)
        assertEquals(0, HyperOsPhotoPicker.confirm(listOf(button)))
        assertEquals(1, HyperOsPhotoPicker.confirm(listOf(button, button.copy(id = "$picker:id/confirm_button"))))
        assertNull(HyperOsPhotoPicker.confirm(listOf(button.copy(packageName = CHATGPT_PACKAGE))))
    }

    private fun tiles(vararg labels: String) = buildList {
        add(UiNode(className = "android.widget.FrameLayout", clickable = true, description = "相机", packageName = picker))
        for (label in labels) {
            val tile = size
            add(UiNode(className = "android.widget.FrameLayout", clickable = true, description = label, packageName = picker))
            add(UiNode(id = "$picker:id/checkbox_touch_area", className = "android.widget.CheckBox",
                clickable = true, packageName = picker, parent = tile))
        }
    }

    private fun millis(value: String): Long = Instant.parse(value).toEpochMilli()
}
