package com.chatgptbridge.companion

import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale

internal object HyperOsPhotoPicker {
    const val PACKAGE = "com.android.photopicker"
    private const val CHECKBOX = "$PACKAGE:id/checkbox_touch_area"
    private const val CONFIRM = "$PACKAGE:id/confirm_button"
    private const val FRESHNESS_MS = 90_000L
    private val chineseTimestamp = Regex(
        """([0-9]{4})年([0-9]{1,2})月([0-9]{1,2})日\s*([0-9]{1,2}):([0-9]{1,2}):([0-9]{1,2})""",
    )
    private val englishFormats = listOf("MMMM d, uuuu, h:m:s a", "MMM d, uuuu, h:m:s a")
        .map { DateTimeFormatter.ofPattern(it, Locale.ENGLISH) }

    fun timestamp(description: String, zone: ZoneId = ZoneId.systemDefault()): Long? {
        val label = description.trim()
        val value = when {
            label.startsWith("照片，") || label.startsWith("照片,") -> label.drop(3).trim()
            label.startsWith("photo,", ignoreCase = true) -> label.drop(6).trim()
            else -> label
        }
        chineseTimestamp.matchEntire(value)?.let { match ->
            val (year, month, day, hour, minute, second) = match.destructured
            return runCatching {
                LocalDateTime.of(year.toInt(), month.toInt(), day.toInt(), hour.toInt(), minute.toInt(), second.toInt())
                    .atZone(zone).toInstant().toEpochMilli()
            }.getOrNull()
        }
        val iso = if (value.getOrNull(10) == ' ') value.replaceRange(10, 11, "T") else value
        runCatching { OffsetDateTime.parse(iso).toInstant().toEpochMilli() }.getOrNull()?.let { return it }
        val localFormats = listOf(DateTimeFormatter.ISO_LOCAL_DATE_TIME,
            DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM)) + englishFormats
        return localFormats.firstNotNullOfOrNull { format ->
            runCatching { LocalDateTime.parse(if (format == DateTimeFormatter.ISO_LOCAL_DATE_TIME) iso else value, format)
                .atZone(zone).toInstant().toEpochMilli() }.getOrNull()
        }
    }

    fun batchCheckboxes(
        nodes: List<UiNode>,
        stageStartMillis: Long,
        stagedMillis: List<Long>,
        zone: ZoneId = ZoneId.systemDefault(),
        selected: Boolean = false,
    ): List<Int>? {
        if (stagedMillis.isEmpty()) return null
        val checkboxes = nodes.indices.filter { index ->
            val checkbox = nodes[index]
            val tile = nodes.getOrNull(checkbox.parent)
            checkbox.packageName == PACKAGE && checkbox.id == CHECKBOX && checkbox.visible &&
                checkbox.enabled && checkbox.clickable && tile?.className == "android.widget.FrameLayout" &&
                tile.packageName == PACKAGE && tile.window == checkbox.window && tile.clickable && tile.visible
        }
        val topWindow = checkboxes.minOfOrNull { nodes[it].window } ?: return null
        val tiles = checkboxes.filter { nodes[it].window == topWindow }.sortedBy { nodes[it].parent }
        val batch = tiles.take(stagedMillis.size)
        if (batch.size != stagedMillis.size) return null
        val displayedTimes = batch.map { timestamp(nodes[nodes[it].parent].description, zone) ?: return null }
        if (displayedTimes.any { it < stageStartMillis - FRESHNESS_MS }) return null

        // Recent private photos can also satisfy the freshness window. Match the staged seconds
        // and reject a visible tie beyond the batch, since the picker has no MediaStore row IDs.
        val expectedSeconds = stagedMillis.map { it / 1000L }.sorted()
        if (displayedTimes.map { it / 1000L }.sorted() != expectedSeconds) return null
        val nextTile = tiles.getOrNull(stagedMillis.size)
        val nextTime = nextTile?.let { timestamp(nodes[nodes[it].parent].description, zone) }
        if (nextTime != null && nextTime / 1000L in expectedSeconds) return null
        if (tiles.filter { nodes[it].checked } != if (selected) batch else emptyList()) return null
        return batch
    }

    fun confirm(nodes: List<UiNode>): Int? {
        val candidate = nodes.indices.filter {
            val node = nodes[it]
            node.packageName == PACKAGE && node.id == CONFIRM && node.visible && node.enabled && node.clickable
        }
        return if (candidate.isEmpty()) ChatGptUiSelectors.confirmPhoto(nodes, PACKAGE) else candidate.singleOrNull()
    }
}
