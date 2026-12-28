use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::{commands::DownloadRequest, AppState};

/// Hosts the downloader may fetch files from.
const ALLOWED_HOST_SUFFIXES: &[&str] = &[
    "tiktokcdn.com",
    "tiktokcdn-eu.com",
    "tiktokcdn-us.com",
    "tiktokv.com",
    "tiktokv.eu",
    "tiktok.com",
    "ibytedtos.com",
    "byteoversea.com",
    "ttwstatic.com",
    "muscdn.com",
];

/// Fallback when the page does not provide a user agent.
const FALLBACK_USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadJob {
    pub job: u64,
    pub id: String,
    pub file: String,
    /// running | done | error
    pub state: String,
    pub received: u64,
    pub total: u64,
    pub error: Option<String>,
}

/// Checks whether a video URL comes from the TikTok CDN (https, allowed host).
pub fn url_allowed(raw: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(raw) else {
        return false;
    };
    if url.scheme() != "https" {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    ALLOWED_HOST_SUFFIXES
        .iter()
        .any(|suffix| host == *suffix || host.ends_with(&format!(".{suffix}")))
}

/// File name from author + video id; safe characters only.
pub fn file_name(author: Option<&str>, id: &str) -> String {
    let clean = |s: &str| -> String {
        s.chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
            .take(40)
            .collect()
    };
    let id = clean(id);
    match author.map(clean).filter(|a| !a.is_empty()) {
        Some(author) => format!("{author}-{id}.mp4"),
        None => format!("tiktok-{id}.mp4"),
    }
}

/// Updates an entry in the download list.
pub fn update_job(app: &AppHandle, job: u64, change: impl FnOnce(&mut DownloadJob)) {
    let state = app.state::<AppState>();
    let mut downloads = state.downloads.lock().unwrap();
    if let Some(entry) = downloads.iter_mut().find(|j| j.job == job) {
        change(entry);
    }
}

/// Downloads a video URL into the app's downloads folder.
///
/// `cookies` and `user_agent` come from the webview: the CDN URLs are bound to
/// the session (tt_chain_token & co.), without cookies the CDN answers 403.
pub async fn run(
    app: AppHandle,
    job: u64,
    req: DownloadRequest,
    cookies: String,
    user_agent: Option<String>,
) {
    let result = download(&app, job, &req, &cookies, user_agent.as_deref()).await;
    let (state, error) = match result {
        Ok(()) => ("done".to_string(), None),
        Err(message) => ("error".to_string(), Some(message)),
    };
    update_job(&app, job, |entry| {
        entry.state = state;
        entry.error = error;
    });
}

async fn download(
    app: &AppHandle,
    job: u64,
    req: &DownloadRequest,
    cookies: &str,
    user_agent: Option<&str>,
) -> Result<(), String> {
    let dir = app
        .path()
        .download_dir()
        .map_err(|e| format!("Downloads folder not found: {e}"))?
        .join("TikTokNative");
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| format!("Cannot create downloads folder: {e}"))?;

    let target = dir.join(file_name(req.author.as_deref(), &req.id));
    let client = reqwest::Client::builder()
        .user_agent(user_agent.unwrap_or(FALLBACK_USER_AGENT))
        .build()
        .map_err(|e| e.to_string())?;

    let request = |range: bool| {
        let mut builder = client
            .get(&req.url)
            .header(reqwest::header::REFERER, "https://www.tiktok.com/")
            .header(reqwest::header::ORIGIN, "https://www.tiktok.com")
            .header(reqwest::header::ACCEPT, "*/*");
        if !cookies.is_empty() {
            builder = builder.header(reqwest::header::COOKIE, cookies);
        }
        if range {
            // Some CDN nodes only return the body when a Range header is set.
            builder = builder.header(reqwest::header::RANGE, "bytes=0-");
        }
        builder
    };

    let mut response = request(false)
        .send()
        .await
        .map_err(|e| format!("Connection failed: {e}"))?;

    if response.status() == reqwest::StatusCode::FORBIDDEN {
        response = request(true)
            .send()
            .await
            .map_err(|e| format!("Connection failed: {e}"))?;
    }

    if !response.status().is_success() {
        return Err(format!("Server answered with HTTP {}", response.status()));
    }

    let total = response.content_length().unwrap_or(0);
    update_job(app, job, |entry| entry.total = total);

    // Write to a .part file so quitting mid-download never leaves a broken video behind.
    let partial = target.with_extension("mp4.part");
    let mut file = tokio::fs::File::create(&partial)
        .await
        .map_err(|e| format!("Cannot write file: {e}"))?;

    let mut received: u64 = 0;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("Transfer interrupted: {e}"))?
    {
        tokio::io::AsyncWriteExt::write_all(&mut file, &chunk)
            .await
            .map_err(|e| format!("Write failed: {e}"))?;
        received += chunk.len() as u64;

        update_job(app, job, |entry| entry.received = received);
    }

    tokio::io::AsyncWriteExt::flush(&mut file)
        .await
        .map_err(|e| format!("Write failed: {e}"))?;
    drop(file.into_std().await);

    if received == 0 {
        let _ = tokio::fs::remove_file(&partial).await;
        return Err("Server returned an empty file".to_string());
    }

    tokio::fs::rename(&partial, &target)
        .await
        .map_err(|e| format!("Cannot write file: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_https_cdn_hosts_are_allowed() {
        assert!(url_allowed(
            "https://v16-webapp-prime.tiktok.com/video/tos/alisg/abc/?a=1988"
        ));
        assert!(url_allowed("https://v16-webapp.tiktokcdn-eu.com/x.mp4"));
        assert!(!url_allowed("http://v16-webapp.tiktok.com/x.mp4"));
        assert!(!url_allowed("https://evil.example.com/x.mp4"));
        assert!(!url_allowed("https://tiktok.com.evil.example/x.mp4"));
        assert!(!url_allowed("file:///C:/Windows/win.ini"));
        assert!(!url_allowed("not a url"));
    }

    #[test]
    fn file_names_are_sanitized() {
        assert_eq!(file_name(Some("max.muster"), "123"), "max.muster-123.mp4");
        assert_eq!(file_name(Some("../..\\evil"), "123"), "....evil-123.mp4");
        assert_eq!(file_name(None, "123"), "tiktok-123.mp4");
        assert_eq!(file_name(Some(""), "123"), "tiktok-123.mp4");
    }
}
