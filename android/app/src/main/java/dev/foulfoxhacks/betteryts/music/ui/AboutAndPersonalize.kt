package dev.foulfoxhacks.betteryts.music.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.foulfoxhacks.betteryts.music.R
import dev.foulfoxhacks.betteryts.music.ui.theme.Brand
import dev.foulfoxhacks.betteryts.music.ui.theme.ButtonTextStyle
import dev.foulfoxhacks.betteryts.music.ui.theme.Palettes

@Composable
fun SwitchRow(title: String, description: String, checked: Boolean, onToggle: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth().clickable { onToggle(!checked) }.padding(horizontal = 16.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f).padding(end = 12.dp)) {
            Text(title, color = Brand.Paper, fontWeight = FontWeight.Bold)
            Text(description, color = Brand.Muted, fontSize = 13.sp)
        }
        Switch(checked, onToggle, colors = SwitchDefaults.colors(checkedThumbColor = Brand.GoldInk, checkedTrackColor = Brand.Gold))
    }
}

/** Settings › Personalize: accent, colours from the album art, start tab, autoplay. */
@Composable
fun PersonalizeSection(vm: AppViewModel) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text("Accent", Modifier.padding(horizontal = 16.dp), color = Brand.Muted, fontSize = 13.sp)
        LazyRow(contentPadding = PaddingValues(horizontal = 16.dp, vertical = 6.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            item {
                Box(
                    Modifier.size(36.dp).clip(CircleShape).background(Palettes.byId(vm.settings.theme).accent)
                        .border(if (vm.accent == null) 3.dp else 1.dp, if (vm.accent == null) Brand.Paper else Brand.Line, CircleShape)
                        .clickable { vm.chooseAccent(null) },
                    contentAlignment = Alignment.Center,
                ) { Text("A", color = Brand.Ink, fontWeight = FontWeight.Black, fontSize = 12.sp) }
            }
            items(Palettes.accents) { argb ->
                Box(
                    Modifier.size(36.dp).clip(CircleShape).background(Color(argb))
                        .border(if (vm.accent == argb) 3.dp else 0.dp, Brand.Paper, CircleShape)
                        .clickable { vm.chooseAccent(argb) },
                )
            }
        }
        Text("“A” uses the theme's own accent.", Modifier.padding(horizontal = 16.dp), color = Brand.Muted, fontSize = 11.sp)
        SwitchRow("Album colours", "The accent follows the cover of the song that's playing.", vm.albumColors) { vm.updateAlbumColors(it) }
        SwitchRow("Autoplay opened links", "Start playback when you open a song link.", vm.autoplayLinks) { vm.updateAutoplayLinks(it) }
        SwitchRow("Play next automatically", "Advance to the next song when the current one ends.", vm.autoNext) { vm.updateAutoNext(it) }
        SwitchRow("Continue with radio", "Find more songs when your queue is running out.", vm.autoplay) { vm.updateAutoplay(it) }
        Text("Open the app on", Modifier.padding(start = 16.dp, top = 6.dp), color = Brand.Muted, fontSize = 13.sp)
        Row(Modifier.padding(horizontal = 16.dp, vertical = 6.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            listOf(Tab.Home to "Home", Tab.Explore to "Explore", Tab.Library to "Library").forEach { (t, label) ->
                Chip(label, vm.startTab == t) { vm.chooseStartTab(t) }
            }
        }
    }
}

/** Settings › About: logo, developer credits, privacy statement and third-party notices. */
@Composable
fun AboutSection(vm: AppViewModel) {
    var privacy by remember { mutableStateOf(false) }
    var notices by remember { mutableStateOf(false) }
    Column(Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Image(painterResource(R.drawable.brand_logo_dark), "BetterYTS logo", Modifier.fillMaxWidth(0.6f).clip(androidx.compose.foundation.shape.RoundedCornerShape(16.dp)))
        Text("Developed by FoulFoxHacks", color = Brand.Paper, fontWeight = FontWeight.Bold)
        Text("Design, Rust core and Android app by FoulFoxHacks, for the BetterYTS ecosystem (yts.foulfoxhacks.dev).", color = Brand.Muted, fontSize = 13.sp)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            BrandButton("Privacy", { privacy = true })
            BrandButton("Notices", { notices = true })
        }
    }
    if (privacy) TextDialog("Privacy", PRIVACY) { privacy = false }
    if (notices) TextDialog("Third-party notices", NOTICES) { notices = false }
}

@Composable
private fun TextDialog(title: String, body: List<Pair<String, String>>, onDismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = Brand.Raised,
        title = { Text(title, style = MaterialTheme.typography.titleLarge, color = Brand.Paper) },
        text = {
            LazyColumn(Modifier.heightIn(max = 460.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                items(body) { (head, text) ->
                    Column {
                        Text(head, color = Brand.Paper, fontWeight = FontWeight.Bold, fontSize = 14.sp)
                        Text(text, color = Brand.Muted, fontSize = 13.sp)
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = onDismiss) { Text("Close", style = ButtonTextStyle, color = Brand.Gold) } },
    )
}

/** Kept in step with PRIVACY.md at the repository root. */
private val PRIVACY = listOf(
    "In short" to "No account, no ads, no analytics, no tracking. Your library lives on this phone.",
    "Stays on this phone" to "Liked songs, playlists, history, followed artists, stations, smart playlists, search history, listening stats and settings. Listening history stays local unless you explicitly enable the separate History sharing setting on this phone. Local-file plays and listening statistics remain local. Backups are files you save yourself; the app never uploads one.",
    "BetterYTS service" to "Searches, song/playlist/artist look-ups, skip segments and dislike counts go to the BetterYTS API (yts.foulfoxhacks.dev). It sees the search or ID and your IP address, like any website. No account is tied to it.",
    "YouTube" to "Songs play in YouTube's official embedded player (youtube-nocookie.com), so Google receives what that player sends. Radio and stations ask YouTube Music (music.youtube.com) directly for song lists.",
    "Lyrics" to "Song title and artist are sent to LRCLIB to find lyrics, when the Lyrics plugin is on.",
    "BetterYTS Sync" to "Liked songs, playlists, followed artists, dislikes, smart playlists and hidden lists sync through the library vault. Optional listening-history sharing uses a separate encrypted vault and is off on each device until you enable it in Settings › Sync. The sync code never leaves your devices; BetterYTS only stores ciphertext and cannot read it. Turning history sharing off stops future uploads but does not erase the shared copy; erasure is a separate action. Queues, listening stats and search history are not synced.",
    "Only if you use them" to "Connect with Google or Spotify (read-only import; tokens stay on the phone), Listen Together (room messages go to BetterYTS), Send to a VRChat world (only the songs you pick: IDs, titles, channels), scrobbling (only to the service you connect).",
    "Updates" to "The sideload build checks yts.foulfoxhacks.dev for new versions every few hours. The Play build updates through Google Play.",
    "Diagnostics" to "Settings › Diagnostics is local. A copied report leaves out song IDs, searches, tokens and room codes, and is only shared if you paste it somewhere.",
    "Permissions" to "Internet; notifications (playback controls); music files (only for On this phone, when you allow it); install packages (sideload updater only). The app does not ask for your location, contacts, microphone or camera.",
    "Delete everything" to "Clear the app's storage in Android settings, or uninstall. Disconnect Google in Library to revoke its token.",
)

private val NOTICES = listOf(
    "YouTube" to "Playback uses YouTube's IFrame Player API under YouTube's API Services Terms.",
    "SponsorBlock" to "Skip segment data from SponsorBlock (sponsor.ajay.app), CC BY-NC-SA 4.0.",
    "Return YouTube Dislike" to "Dislike estimates from returnyoutubedislike.com.",
    "LRCLIB" to "Lyrics from lrclib.net.",
    "Open source" to "Rust: serde, serde_json, ureq, rustls, jni (MIT/Apache-2.0). Android: Jetpack Compose, AndroidX, Media3, OkHttp (Apache-2.0).",
)

/** Settings › Playback extras: skip disliked songs, SponsorBlock categories, scrobbling. */
@Composable
fun PlaybackExtras(vm: AppViewModel) {
    var token by remember { mutableStateOf("") }
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        SwitchRow("Skip songs you disliked", "Thumbs-down a song (player or ⋮ menu): stations never play it, and the queue skips it.", vm.skipDisliked) { vm.updateSkipDisliked(it) }
        if (vm.pluginOn("sponsorblock")) {
            Text("SponsorBlock skips", Modifier.padding(start = 16.dp, top = 8.dp), color = Brand.Paper, fontWeight = FontWeight.Bold)
            Text("Community-marked parts of videos to jump over. Each skip can be undone from the message.", Modifier.padding(horizontal = 16.dp), color = Brand.Muted, fontSize = 13.sp)
            LazyRow(contentPadding = PaddingValues(horizontal = 16.dp, vertical = 6.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                items(vm.settings.sponsorCatalog) { (id, name) ->
                    val on = id in vm.settings.sponsorCategories
                    Chip(name, on) { vm.setSponsorCategory(id, !on) }
                }
            }
        }
        Text("Scrobbling", Modifier.padding(start = 16.dp, top = 8.dp), color = Brand.Paper, fontWeight = FontWeight.Bold)
        if (vm.settings.scrobbling) {
            Text("Sending what you play to ListenBrainz${vm.scrobbleUser?.let { " as $it" } ?: ""} (songs you play at least halfway or 4 minutes).", Modifier.padding(horizontal = 16.dp), color = Brand.Muted, fontSize = 13.sp)
            BrandButton("Disconnect", { vm.disconnectScrobbling() }, Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
        } else {
            Text("Keep a listening history on ListenBrainz (open, non-profit). Paste your user token from listenbrainz.org › Settings. It stays on this phone.", Modifier.padding(horizontal = 16.dp), color = Brand.Muted, fontSize = 13.sp)
            Row(Modifier.padding(horizontal = 16.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                androidx.compose.material3.OutlinedTextField(
                    token, { token = it.trim().take(100) }, Modifier.weight(1f), singleLine = true,
                    placeholder = { Text("ListenBrainz token", color = Brand.Muted) },
                    visualTransformation = androidx.compose.ui.text.input.PasswordVisualTransformation(),
                    colors = androidx.compose.material3.OutlinedTextFieldDefaults.colors(focusedBorderColor = Brand.Gold, unfocusedBorderColor = Brand.Line, cursorColor = Brand.Gold, focusedTextColor = Brand.Paper, unfocusedTextColor = Brand.Paper),
                )
                BrandButton("Connect", { vm.connectScrobbling(token); token = "" }, primary = true, enabled = token.length >= 8)
            }
        }
    }
}

/** Settings › Sync: end-to-end encrypted library sync with the website and other devices. */
@Composable
fun SyncCard(vm: AppViewModel) {
    val context = androidx.compose.ui.platform.LocalContext.current
    var code by remember { mutableStateOf("") }
    var leaving by remember { mutableStateOf(false) }
    var enablingHistory by remember { mutableStateOf(false) }
    var erasingHistory by remember { mutableStateOf(false) }
    var resettingHistory by remember { mutableStateOf(false) }
    androidx.compose.runtime.LaunchedEffect(Unit) { vm.refreshSync() }
    val s = vm.syncStatus
    Column(Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("Keep liked songs, playlists, followed artists, dislikes, hidden lists and smart playlists the same here, on the website and on your other devices. Listening history has separate, optional sharing controls below; local-file plays and listening statistics stay on this device. The server only stores encrypted data it can't read.", color = Brand.Muted, fontSize = 13.sp)
        if (!s.enabled) {
            BrandButton(if (vm.syncBusy) "Turning on…" else "Turn on sync", { vm.startSync(null) }, primary = true, enabled = !vm.syncBusy)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                androidx.compose.material3.OutlinedTextField(
                    code, { code = it.take(80) }, Modifier.weight(1f), singleLine = true,
                    placeholder = { Text("BTS1-… code from another device", color = Brand.Muted) },
                    colors = androidx.compose.material3.OutlinedTextFieldDefaults.colors(focusedBorderColor = Brand.Gold, unfocusedBorderColor = Brand.Line, cursorColor = Brand.Gold, focusedTextColor = Brand.Paper, unfocusedTextColor = Brand.Paper),
                )
                BrandButton("Join", { vm.startSync(code) }, enabled = !vm.syncBusy && code.trim().length >= 52)
            }
        } else {
            val ago = if (s.lastSync == 0L) "not yet" else java.text.DateFormat.getDateTimeInstance(java.text.DateFormat.SHORT, java.text.DateFormat.SHORT).format(java.util.Date(s.lastSync))
            Text("On · last synced $ago", color = Brand.Paper, fontWeight = FontWeight.Bold)
            s.lastError?.let { Text(it, color = Brand.Ember, fontSize = 13.sp) }
            LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                item { BrandButton(if (vm.syncBusy) "Syncing…" else "Sync now", { vm.syncNow() }, primary = true, enabled = !vm.syncBusy, icon = AppIcons.Refresh) }
                item { BrandButton("Show code", { vm.showSyncCode() }) }
                item { BrandButton("Turn off", { leaving = true }) }
            }
        }
        vm.syncCodeShown?.let { c ->
            Column(Modifier.fillMaxWidth().card().padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("Your sync code", color = Brand.Paper, fontWeight = FontWeight.Bold)
                Text(c, color = Brand.Gold, fontSize = 13.sp, fontFamily = androidx.compose.ui.text.font.FontFamily.Monospace)
                Text("Enter it on the website (Settings › Sync) or in BetterYTS Music on another device. Anyone with it can read your synced library, so keep it private.", color = Brand.Muted, fontSize = 12.sp)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    BrandButton("Copy", { copyText(context, "BetterYTS sync code", c); vm.message = "Sync code copied" }, icon = AppIcons.Copy)
                    BrandButton("Hide", { vm.syncCodeShown = null })
                }
            }
        }
    }
    Column(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 12.dp).card().padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("Listening history sharing", color = Brand.Paper, fontWeight = FontWeight.Bold)
        Text("A separate encrypted vault. Each device must opt in. Shares up to 300 recent YouTube plays; device files never leave this phone.", color = Brand.Muted, fontSize = 12.sp)
        val history = vm.historySyncStatus
        if (!s.enabled || !history.librarySyncEnabled) {
            Text("Turn on library Sync before enabling history sharing.", color = Brand.Muted, fontSize = 12.sp)
        } else if (!history.enabled) {
            history.lastError?.let { Text(it, color = Brand.Ember, fontSize = 12.sp) }
            BrandButton(
                if (vm.historySyncBusy) "Enabling…" else "Enable history sharing on this phone",
                { enablingHistory = true },
                primary = true,
                enabled = !vm.historySyncBusy,
            )
        } else {
            val last = if (history.lastSync == 0L) "not yet" else java.text.DateFormat.getDateTimeInstance(java.text.DateFormat.SHORT, java.text.DateFormat.SHORT).format(java.util.Date(history.lastSync))
            Text("Sharing on · last synced $last", color = Brand.Paper, fontWeight = FontWeight.Bold)
            history.lastError?.let { Text(it, color = Brand.Ember, fontSize = 12.sp) }
            if (vm.historySyncNeedsReset) {
                BrandButton("Start a new shared history vault", { resettingHistory = true }, enabled = !vm.historySyncBusy, primary = true)
            }
            LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                item { BrandButton(if (vm.historySyncBusy) "Syncing…" else "Sync history now", { vm.syncHistoryNow() }, primary = true, enabled = !vm.historySyncBusy, icon = AppIcons.Refresh) }
                item { BrandButton("Turn off here", { vm.disableHistorySync() }, enabled = !vm.historySyncBusy) }
                item { BrandButton("Erase shared copy", { erasingHistory = true }, enabled = !vm.historySyncBusy) }
            }
        }
        Text("Turning sharing off stops future uploads from this phone but does not delete the shared copy. Erasing the shared copy is separate; other opted-in devices may upload again.", color = Brand.Muted, fontSize = 11.sp)
    }
    if (enablingHistory) {
        AlertDialog(
            onDismissRequest = { enablingHistory = false },
            containerColor = Brand.Raised,
            title = { Text("Enable history sharing?", style = MaterialTheme.typography.titleLarge, color = Brand.Paper) },
            text = { Text("Upload this phone's current recent YouTube listening history to a separate encrypted vault for other devices that opt in. Local files and listening statistics are excluded. You can turn future sharing off later, but that will not erase the uploaded copy.", color = Brand.Paper) },
            confirmButton = { TextButton(onClick = { enablingHistory = false; vm.enableHistorySync() }) { Text("Enable sharing", style = ButtonTextStyle, color = Brand.Gold) } },
            dismissButton = { TextButton(onClick = { enablingHistory = false }) { Text("Cancel", style = ButtonTextStyle, color = Brand.Muted) } },
        )
    }
    if (resettingHistory) {
        AlertDialog(
            onDismissRequest = { resettingHistory = false },
            containerColor = Brand.Raised,
            title = { Text("Start a new shared history vault?", style = MaterialTheme.typography.titleLarge, color = Brand.Paper) },
            text = { Text("The previous shared copy is missing or was erased. This clears only this phone's old history-sync baseline and uploads its current recent YouTube history to a fresh encrypted vault. Your local history and local-file plays stay on this phone. Other devices with the same warning must also reset after you decide which copy to keep.", color = Brand.Paper) },
            confirmButton = { TextButton(onClick = { resettingHistory = false; vm.resetHistorySync() }) { Text("Start new vault", style = ButtonTextStyle, color = Brand.Gold) } },
            dismissButton = { TextButton(onClick = { resettingHistory = false }) { Text("Cancel", style = ButtonTextStyle, color = Brand.Muted) } },
        )
    }
    if (erasingHistory) {
        AlertDialog(
            onDismissRequest = { erasingHistory = false },
            containerColor = Brand.Raised,
            title = { Text("Erase shared history?", style = MaterialTheme.typography.titleLarge, color = Brand.Paper) },
            text = { Text("Permanently delete the separate encrypted history copy. This phone's local history stays. Other devices with a missing-vault warning must explicitly start a new shared vault after you decide which history copy to keep.", color = Brand.Paper) },
            confirmButton = { TextButton(onClick = { erasingHistory = false; vm.eraseHistorySync() }) { Text("Erase shared copy", style = ButtonTextStyle, color = Brand.Ember) } },
            dismissButton = { TextButton(onClick = { erasingHistory = false }) { Text("Cancel", style = ButtonTextStyle, color = Brand.Muted) } },
        )
    }
    if (leaving) {
        AlertDialog(
            onDismissRequest = { leaving = false },
            containerColor = Brand.Raised,
            title = { Text("Turn off sync?", style = MaterialTheme.typography.titleLarge, color = Brand.Paper) },
            text = { Text("Your library stays on this phone. You can also delete the encrypted copy on the server (your other devices keep their own libraries).", color = Brand.Paper) },
            confirmButton = { TextButton(onClick = { leaving = false; vm.leaveSync(erase = true) }) { Text("Turn off and delete", style = ButtonTextStyle, color = Brand.Ember) } },
            dismissButton = { TextButton(onClick = { leaving = false; vm.leaveSync(erase = false) }) { Text("Just this phone", style = ButtonTextStyle, color = Brand.Gold) } },
        )
    }
}
