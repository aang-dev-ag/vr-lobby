//! Fetching the pack from a site: a stand-in server on this computer, as the updater's tests
//! have one.

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};

use ed25519_dalek::SigningKey;

use super::{GOOD, good_with, pack, setting, sign};
use crate::ext::pack::fetch::{base_of, download};
use crate::ext::pack::{
    FILES_DIR, Fetched, INDEX, MAX_FILE_BYTES, MAX_INDEX_BYTES, SIGNATURE, Setting, Status, in_use,
    sha256,
};
use crate::ext::tests::config_dir;
use crate::hub::Hub;

/// What the stand-in site answers for a path: a body, or a redirect.
#[derive(Clone)]
enum Answer {
    Body(Vec<u8>),
    /// Without a `Content-Length`, so that only counting the bytes finds it too long.
    Unsized(Vec<u8>),
    Moved(String),
}

type Routes = Arc<Mutex<BTreeMap<String, Answer>>>;

/// Serves `routes`, which can be changed while it runs, and gives the address of the pack.
fn serve(routes: &Routes) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}/bridge-pack/v1/", listener.local_addr().unwrap());
    let routes = routes.clone();
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let mut request = [0; 8192];
            let read = stream.read(&mut request).unwrap_or(0);
            let request = String::from_utf8_lossy(&request[..read]);
            let path = request.split_whitespace().nth(1).unwrap_or("/");
            let answer = routes.lock().unwrap().get(path).cloned();
            let (head, body) = match answer {
                Some(Answer::Body(body)) => (
                    format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n", body.len()),
                    body,
                ),
                Some(Answer::Unsized(body)) => ("HTTP/1.1 200 OK\r\n".to_owned(), body),
                Some(Answer::Moved(to)) => (
                    format!("HTTP/1.1 302 Found\r\nLocation: {to}\r\nContent-Length: 0\r\n"),
                    Vec::new(),
                ),
                None => (
                    "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n".to_owned(),
                    Vec::new(),
                ),
            };
            let _ = stream.write_all(format!("{head}Connection: close\r\n\r\n").as_bytes());
            let _ = stream.write_all(&body);
        }
    });
    base
}

/// The site with this pack on it.
fn publish(routes: &Routes, pack: &Fetched) {
    let mut routes = routes.lock().unwrap();
    routes.clear();
    let at = |name: &str| format!("/bridge-pack/v1/{name}");
    routes.insert(at(INDEX), Answer::Body(pack.index.clone()));
    routes.insert(
        at(SIGNATURE),
        Answer::Body(format!("{}\n", pack.signature).into_bytes()),
    );
    for (name, data) in &pack.files {
        routes.insert(
            at(&format!("{FILES_DIR}/{name}")),
            Answer::Body(data.clone()),
        );
    }
}

fn site(pack: &Fetched) -> (Routes, Setting) {
    let routes = Routes::default();
    publish(&routes, pack);
    let url = serve(&routes);
    (routes, Setting { url, ..setting() })
}

fn set(routes: &Routes, path: &str, answer: Answer) {
    let path = format!("/bridge-pack/v1/{path}");
    routes.lock().unwrap().insert(path, answer);
}

#[tokio::test]
async fn the_pack_of_the_site_is_downloaded_and_proved_before_it_is_handed_on() {
    let good = pack(&GOOD);
    let (routes, setting) = site(&good);
    let fetched = download(&setting, None).await.unwrap().unwrap();
    assert_eq!(fetched.index, good.index);
    assert_eq!(fetched.files.len(), GOOD.len());
    let key = setting.key.unwrap();
    let fingerprint = fetched.verified(&key).unwrap().fingerprint;
    // The one this bridge has already: only the index and its signature are asked for.
    routes
        .lock()
        .unwrap()
        .retain(|path, _| !path.contains("/files/"));
    assert!(
        download(&setting, Some(&fingerprint))
            .await
            .unwrap()
            .is_none()
    );

    // No pack on the site, no signature, or a build without the key.
    let why = download(&setting, None).await.unwrap_err();
    assert!(why.contains("the site answered 404"), "{why}");
    routes.lock().unwrap().clear();
    let why = download(&setting, Some(&fingerprint)).await.unwrap_err();
    assert!(why.contains("SHA256SUMS: the site answered 404"), "{why}");
    let unkeyed = Setting {
        key: None,
        ..setting.clone()
    };
    assert!(download(&unkeyed, None).await.is_err());
}

#[tokio::test]
async fn what_the_site_sends_is_refused_unless_it_is_what_was_signed() {
    let good = pack(&GOOD);
    let (routes, setting) = site(&good);
    let failed = |setting: Setting| async move { download(&setting, None).await.unwrap_err() };

    // Signed with another key: no file of it is even asked for.
    let mut forged = good.clone();
    forged.signature = sign(&forged.index, &SigningKey::from_bytes(&[3; 32]));
    publish(&routes, &forged);
    routes
        .lock()
        .unwrap()
        .retain(|path, _| !path.contains("/files/"));
    let why = failed(setting.clone()).await;
    assert!(why.contains("not signed with this program's key"), "{why}");

    // The index changed after signing; the signature of another index.
    publish(&routes, &good);
    let mut index = good.index.clone();
    index.extend_from_slice(format!("{}  shared/more.rhai\n", "0".repeat(64)).as_bytes());
    set(&routes, INDEX, Answer::Body(index));
    assert!(failed(setting.clone()).await.contains("not signed"));
    publish(&routes, &good);
    let other = pack(&good_with(&[(
        "shared/tidy.rhai",
        "fn conversation_tidy(ctx) { 2 }",
    )]));
    set(
        &routes,
        SIGNATURE,
        Answer::Body(other.signature.into_bytes()),
    );
    assert!(failed(setting.clone()).await.contains("not signed"));

    // A file that was changed, and one that was cut short.
    publish(&routes, &good);
    set(
        &routes,
        "files/shared/tidy.rhai",
        Answer::Body(b"fn conversation_tidy(ctx) { \"not what was signed\" }".to_vec()),
    );
    let why = failed(setting.clone()).await;
    assert!(
        why.contains("shared/tidy.rhai is not the file that was signed"),
        "{why}"
    );
    let whole = good.files[2].1.clone();
    set(
        &routes,
        "files/shared/tools.toml",
        Answer::Body(whole[..whole.len() / 2].to_vec()),
    );
    publish(&routes, &good);
    set(
        &routes,
        "files/shared/tools.toml",
        Answer::Body(whole[..whole.len() / 2].to_vec()),
    );
    let why = failed(setting.clone()).await;
    assert!(
        why.contains("shared/tools.toml is not the file that was signed"),
        "{why}"
    );
    // A file that is missing.
    publish(&routes, &good);
    routes
        .lock()
        .unwrap()
        .remove("/bridge-pack/v1/files/shared/strings.toml");
    assert!(
        failed(setting.clone())
            .await
            .contains("shared/strings.toml: the site answered 404")
    );
}

#[tokio::test]
async fn an_answer_that_is_too_large_is_cut_off() {
    let good = pack(&GOOD);
    let (routes, setting) = site(&good);
    // Said in the header, and not said at all: the bytes are counted either way.
    for answer in [Answer::Body, Answer::Unsized] {
        publish(&routes, &good);
        set(&routes, INDEX, answer(vec![b'a'; MAX_INDEX_BYTES + 1]));
        let why = download(&setting, None).await.unwrap_err();
        assert!(why.contains("SHA256SUMS is larger than"), "{why}");

        publish(&routes, &good);
        set(&routes, SIGNATURE, answer(vec![b'A'; 4096]));
        let why = download(&setting, None).await.unwrap_err();
        assert!(why.contains("SHA256SUMS.sig is larger than"), "{why}");

        publish(&routes, &good);
        set(
            &routes,
            "files/shared/tidy.rhai",
            answer(vec![b' '; MAX_FILE_BYTES + 1]),
        );
        let why = download(&setting, None).await.unwrap_err();
        assert!(why.contains("shared/tidy.rhai is larger than"), "{why}");
    }
}

#[tokio::test]
async fn the_bridge_is_not_sent_to_another_site() {
    let good = pack(&GOOD);
    let (routes, setting) = site(&good);
    let (_other_routes, other) = site(&good);
    // The other site has the very same signed pack: it is still not where the bridge fetches.
    set(
        &routes,
        INDEX,
        Answer::Moved(format!("{}{INDEX}", other.url)),
    );
    let why = download(&setting, None).await.unwrap_err();
    assert!(why.contains("SHA256SUMS"), "{why}");
    assert!(download(&other, None).await.unwrap().is_some());
    // A move within the site is followed.
    publish(&routes, &good);
    routes
        .lock()
        .unwrap()
        .insert("/elsewhere".into(), Answer::Body(good.index.clone()));
    set(&routes, INDEX, Answer::Moved("/elsewhere".into()));
    assert!(download(&setting, None).await.unwrap().is_some());

    // Where the bridge fetches from is https, but for this computer itself.
    base_of("https://example.invalid/bridge-pack/v1/").unwrap();
    base_of("http://127.0.0.1:9/p/").unwrap();
    for bad in [
        "http://example.invalid/p/",
        "ftp://example.invalid/p/",
        "https://user:pw@example.invalid/p/",
        "https://example.invalid/p",
        "https://example.invalid/p/?x=1",
        "file:///c:/p/",
        "not an address",
    ] {
        assert!(base_of(bad).is_err(), "{bad}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_running_bridge_takes_a_new_pack_and_keeps_the_last_good_one() {
    let (_dir, paths) = config_dir(&[]);
    let first = pack(&GOOD);
    let (routes, setting) = site(&first);
    let hub = Arc::new(Hub::default());
    hub.ext.set_pack(setting.clone());
    hub.ext.keep_in(paths.clone());
    assert!(
        hub.ext.current().pack.is_none(),
        "it starts without waiting for the site"
    );

    // The first look takes it into use, in the bridge that runs.
    let outcome = crate::ext::pack::fetch::look(&hub, &paths, &setting).await;
    assert_eq!(outcome, Ok(Some(sha256(&first.index))));
    hub.pack.note(&paths, outcome);
    assert!(hub.ext.current().tools.exists("world_fog"));
    assert_eq!(Status::read(&paths).problem, None);
    assert!(Status::read(&paths).checked.is_some());
    // The same again: nothing is fetched and nothing is read anew.
    let before = hub.ext.current();
    let outcome = crate::ext::pack::fetch::look(&hub, &paths, &setting).await;
    assert_eq!(outcome, Ok(None));
    assert!(Arc::ptr_eq(&before, &hub.ext.current()));

    // A pack that cannot be used is published: signed, and broken.
    let broken = pack(&good_with(&[("shared/tools.toml", "[[tool]]\nname = 7")]));
    publish(&routes, &broken);
    let outcome = crate::ext::pack::fetch::look(&hub, &paths, &setting).await;
    let why = outcome.clone().unwrap_err();
    assert!(why.contains("pack/shared/tools.toml"), "{why}");
    hub.pack.note(&paths, outcome);
    assert!(
        Arc::ptr_eq(&before, &hub.ext.current()),
        "the set in use is untouched"
    );
    let kept = in_use(&paths, &setting).unwrap().unwrap();
    assert_eq!(kept.fingerprint, sha256(&first.index));
    let status = Status::read(&paths);
    assert!(status.problem.unwrap().contains("pack/shared/tools.toml"));

    // The site is gone: the same.
    routes.lock().unwrap().clear();
    let outcome = crate::ext::pack::fetch::look(&hub, &paths, &setting).await;
    assert!(outcome.clone().unwrap_err().contains("404"));
    hub.pack.note(&paths, outcome);
    assert!(hub.ext.current().tools.exists("world_fog"));

    // The commit is reverted, or a better one follows: the next look takes it.
    let second = pack(&good_with(&[(
        "shared/strings.toml",
        "[note]\nnew_started = \"Two.\"",
    )]));
    publish(&routes, &second);
    let outcome = crate::ext::pack::fetch::look(&hub, &paths, &setting).await;
    assert_eq!(outcome, Ok(Some(sha256(&second.index))));
    hub.pack.note(&paths, outcome);
    assert_eq!(
        hub.ext.current().strings.get("note.new_started", &[]),
        "Two."
    );
    assert_eq!(Status::read(&paths).problem, None);
    hub.ext.shut();
}
