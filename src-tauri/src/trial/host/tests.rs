use super::*;
use std::io::Read;
use std::os::unix::fs::PermissionsExt;

/// A user's home with a Developer folder, and the folder Braavolabs keeps its private folders in.
pub(crate) struct Place {
    _root: tempfile::TempDir,
    pub home: PathBuf,
    pub base: PathBuf,
}

pub(crate) fn place() -> Place {
    let root = tempfile::tempdir().unwrap();
    let real = std::fs::canonicalize(root.path()).unwrap();
    let (home, base) = (real.join("home"), real.join("config/app-trials"));
    std::fs::create_dir_all(home.join(FOLDER)).unwrap();
    std::fs::create_dir_all(&base).unwrap();
    Place { _root: root, home, base }
}

impl Place {
    pub fn how(&self, network: bool, limit: Duration) -> Launch {
        Launch { home: self.home.clone(), base: self.base.clone(), network, limit, pulse: answering() }
    }
    /// What the app wrote into its own home, once it wrote `word` there.
    pub fn wrote(&self, word: &str) -> String {
        let mut text = String::new();
        for _ in 0..100 {
            text = self.runs().first().and_then(|d| std::fs::read_to_string(d.join("home/out")).ok()).unwrap_or_default();
            if text.contains(word) { return text; }
            std::thread::sleep(Duration::from_millis(100));
        }
        panic!("the app never wrote {word}: {text}");
    }
    pub fn runs(&self) -> Vec<PathBuf> {
        std::fs::read_dir(&self.base).unwrap().flatten().map(|e| e.path()).collect()
    }
}

/// A program of a test under the rules of a trial, with a folder that is its own.
pub(crate) fn under_profile(program: &Path, own: &Path) -> Command {
    let rules = profile(program, &std::fs::canonicalize(std::env::var_os("HOME").unwrap()).unwrap(), &[own.to_path_buf()], false);
    let mut c = Command::new("/usr/bin/sandbox-exec");
    c.args(["-p", &rules, "--"]).arg(program).args(QUIET).env("HOME", own).env("CFFIXED_USER_HOME", own).env("TMPDIR", own);
    c
}

/// A main thread that answers at once.
pub(crate) fn answering() -> Pulse {
    let answered = Arc::new(AtomicBool::new(true));
    let own = answered.clone();
    Pulse::new(move || own.store(true, SeqCst), answered)
}

/// bash without any other program: the app may start none.
pub(crate) fn make_app(folder: &Path, name: &str, id: &str, script: &str) -> PathBuf {
    let app = folder.join(format!("{name}.app"));
    std::fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
    let plist = format!("<?xml version=\"1.0\"?><plist version=\"1.0\"><dict><key>CFBundleIdentifier</key><string>{id}</string><key>CFBundleExecutable</key><string>{name}</string><key>CFBundleName</key><string>{name}</string></dict></plist>");
    std::fs::write(app.join("Contents/Info.plist"), plist).unwrap();
    let exe = app.join("Contents/MacOS").join(name);
    std::fs::write(&exe, format!("#!/bin/bash\nexec > \"$HOME/out\" 2>&1\n{script}\necho done\nwhile :; do :; done\n")).unwrap();
    std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
    app
}

struct Started {
    stop: Arc<AtomicBool>,
    pid: i32,
    over: mpsc::Receiver<End>,
}

fn start(p: &Place, script: &str, network: bool, limit: Duration, wanted: impl Fn() -> bool + Send + 'static) -> Started {
    let app = check_app(&make_app(&p.home.join(FOLDER), "Demo", "com.acme.demo", script), &p.home).unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let ((pid_tx, pid_rx), (over_tx, over)) = (mpsc::channel(), mpsc::channel());
    launch(&app, p.how(network, limit), stop.clone(), wanted, move |pid| pid_tx.send(pid).unwrap(), move |end| { let _ = over_tx.send(end); }).unwrap();
    Started { stop, pid: pid_rx.recv().unwrap(), over }
}

impl Drop for Started {
    /// Also when a test fails: the app would go on without end.
    fn drop(&mut self) {
        self.stop.store(true, SeqCst);
        let _ = self.over.recv_timeout(Duration::from_secs(5));
    }
}

const MINUTE: Duration = Duration::from_secs(60);

impl Started {
    fn ends(&self) -> End {
        let end = self.over.recv_timeout(Duration::from_secs(10)).expect("the app ended");
        // SAFETY: signal 0 only asks whether the group is there.
        assert_eq!(unsafe { libc::killpg(self.pid, 0) }, -1, "the process and its group are gone");
        end
    }
    fn stopped(&self) {
        self.stop.store(true, SeqCst);
        assert_eq!(self.ends(), End::Stopped);
    }
}

#[test]
fn only_apps_below_the_developer_folder() {
    let p = |s: &str| check_path(Path::new(s), Path::new("/Users/dev"));
    assert_eq!(p("/Users/dev/Developer/Demo.app"), Ok(()));
    assert_eq!(p("/Users/dev/Developer/Demo/build/Demo.app"), Ok(()));
    assert_eq!(p("/Users/dev/developer/Demo.app"), Ok(()), "macOS does not tell the case apart");
    assert_eq!(p("Demo.app"), Err(Refusal::NotAbsolute));
    assert_eq!(p("/Users/dev/Developer/Demo"), Err(Refusal::NotAnApp));
    for outside in ["/Applications/Safari.app", "/System/Applications/Notes.app", "/Users/dev/Demo.app", "/Users/dev/Applications/Demo.app", "/Users/dev/library/Demo.app",
        "/Users/dev/Downloads/Demo.app", "/Users/dev/Developer.app", "/Users/devil/Developer/Demo.app", "/Users/dev/Developer/../Downloads/Demo.app"] {
        assert_eq!(p(outside), Err(Refusal::OutsideFolder), "{outside}");
    }
    assert_eq!(p("/Users/dev/Developer/.hidden/Demo.app"), Err(Refusal::Hidden));
    assert_eq!(p("/Users/dev/Developer/x/.Demo.app"), Err(Refusal::Hidden));
    for home in ["/", "/Users", "dev"] {
        assert_eq!(check_path(Path::new("/Users/Developer/Demo.app"), Path::new(home)), Err(Refusal::OutsideFolder), "{home}");
    }
}

#[test]
fn an_app_that_can_never_be_controlled_is_not_started() {
    assert_eq!(check_identity("com.acme.demo", "Demo", "Demo"), Ok(()));
    for (id, name) in [("com.apple.Safari", "Safari"), ("com.braavolabs.desktop", "x"), ("com.acme.mybank", "My Bank"), ("com.apple.Terminal", "x")] {
        assert!(matches!(check_identity(id, name, "x"), Err(Refusal::Blocked(_))), "{id}");
    }
    assert_eq!(check_identity("nodot", "x", "x"), Err(Refusal::BadBundleId));
    for executable in ["", "../evil", ".hidden", "a/b"] {
        assert_eq!(check_identity("com.acme.demo", "x", executable), Err(Refusal::BadBundleId), "{executable}");
    }
}

#[test]
fn the_bundle_on_disk_is_checked() {
    let p = place();
    let folder = p.home.join(FOLDER);
    let link = |to: &Path, at: &Path| std::os::unix::fs::symlink(to, at).unwrap();
    let good = make_app(&folder, "Good", "com.acme.good", "");
    let app = check_app(&good, &p.home).unwrap();
    assert_eq!((app.path(), app.bundle_id(), app.name(), app.executable()), (good.as_path(), "com.acme.good", "Good", "Good"));
    assert!(matches!(check_app(&make_app(&folder, "Fake", "com.apple.Safari", ""), &p.home), Err(Refusal::Blocked(_))));
    assert_eq!(check_app(&folder.join("None.app"), &p.home), Err(Refusal::Missing));
    link(&good, &folder.join("Link.app"));
    assert_eq!(check_app(&folder.join("Link.app"), &p.home), Err(Refusal::Symlink));
    // A linked folder on the way, a linked executable, and a linked folder inside the bundle.
    link(&folder, &folder.join("way"));
    assert_eq!(check_app(&folder.join("way/Good.app"), &p.home), Err(Refusal::Symlink));
    let evil = make_app(&folder, "Evil", "com.acme.evil", "");
    std::fs::remove_file(evil.join("Contents/MacOS/Evil")).unwrap();
    link(Path::new("/bin/sh"), &evil.join("Contents/MacOS/Evil"));
    assert_eq!(check_app(&evil, &p.home), Err(Refusal::Symlink));
    let inner = make_app(&folder, "Inner", "com.acme.inner", "");
    std::fs::rename(inner.join("Contents/MacOS"), folder.join("real")).unwrap();
    link(&folder.join("real"), &inner.join("Contents/MacOS"));
    assert_eq!(check_app(&inner, &p.home), Err(Refusal::Symlink));
    // A folder name with a line break could write its own lines into the question.
    let odd = folder.join("Two\nlines");
    std::fs::create_dir(&odd).unwrap();
    assert_eq!(check_app(&make_app(&odd, "Demo", "com.acme.demo", ""), &p.home), Err(Refusal::Unreadable));
}

#[test]
fn it_gets_nothing_of_the_users_and_leaves_nothing_behind() {
    let p = place();
    let run = start(&p, "compgen -e\necho \"home=$HOME\"\necho \"tmp=$TMPDIR\"\necho x > \"$TMPDIR/mine\" && echo wrote-temp", true, MINUTE, || true);
    let text = p.wrote("done");
    let names: Vec<&str> = text.lines().take_while(|l| !l.contains('=')).collect();
    for name in &names {
        assert!(["HOME", "CFFIXED_USER_HOME", "TMPDIR", "DIRHELPER_USER_DIR_SUFFIX", "PATH", "LANG", "PWD", "OLDPWD", "SHLVL", "_", "__CF_USER_TEXT_ENCODING"].contains(name), "leaked {name}");
    }
    assert!(names.contains(&"HOME") && text.contains("wrote-temp"), "{text}");
    let dirs = p.runs();
    assert_eq!(dirs.len(), 1);
    assert!(text.contains(&format!("home={}/home", dirs[0].display())), "{text}");
    assert_eq!(std::fs::metadata(&dirs[0]).unwrap().permissions().mode() & 0o777, 0o700);
    let temp = PathBuf::from(text.lines().find_map(|l| l.strip_prefix("tmp=")).unwrap());
    assert!(temp.exists());
    // Without this the app would use the screen and control permissions of Braavolabs.
    type Responsible = unsafe extern "C" fn(libc::pid_t) -> libc::pid_t;
    // SAFETY: the symbol has this signature; the pid is our live child.
    let responsible = unsafe {
        let symbol = libc::dlsym(libc::RTLD_DEFAULT, c"responsibility_get_pid_responsible_for_pid".as_ptr());
        assert!(!symbol.is_null());
        std::mem::transmute::<*mut libc::c_void, Responsible>(symbol)(run.pid)
    };
    assert_eq!(responsible, run.pid, "it answers for itself");
    run.stopped();
    assert!(p.runs().is_empty() && !temp.exists(), "the private folders are gone");
}

#[test]
fn it_reads_and_changes_no_file_of_the_user() {
    let p = place();
    let mark = random_name().unwrap();
    let (inside, beside) = (p.home.join("note.txt"), p.home.join(FOLDER).join("other.txt"));
    for f in [&inside, &beside] { std::fs::write(f, &mark).unwrap(); }
    let script = format!("for f in '{}' '{}'; do\nif read -r line < \"$f\"; then echo \"read $line\"; else echo no-read; fi\nif echo x > \"$f\"; then echo changed; else echo no-write; fi\ndone\nif echo x > '{}/new'; then echo made; else echo no-new; fi\nif echo x > \"$0\"; then echo changed; else echo no-self; fi",
        inside.display(), beside.display(), p.home.display());
    let run = start(&p, &script, true, MINUTE, || true);
    let text = p.wrote("done");
    run.stopped();
    assert!(!text.contains(&mark) && !text.contains("changed") && !text.contains("made"), "{text}");
    assert_eq!([text.matches("no-read").count(), text.matches("no-write").count(), text.matches("no-new").count(), text.matches("no-self").count()], [2, 2, 1, 1], "{text}");
    for f in [&inside, &beside] { assert_eq!(std::fs::read_to_string(f).unwrap(), mark); }
    assert!(!p.home.join("new").exists());
}

#[test]
fn the_network_is_open_only_when_the_user_opened_it() {
    for network in [false, true] {
        let p = place();
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        server.set_nonblocking(true).unwrap();
        let port = server.local_addr().unwrap().port();
        let run = start(&p, &format!("if {{ echo hello >&3; }} 3<>/dev/tcp/127.0.0.1/{port}; then echo reached; else echo no-network; fi"), network, MINUTE, || true);
        let text = p.wrote("done");
        run.stopped();
        assert_eq!((text.contains("reached"), text.contains("no-network")), (network, !network), "{text}");
        match server.accept() {
            Ok((mut c, _)) => {
                assert!(network, "a connection came in with the network off");
                c.set_nonblocking(false).unwrap();
                let mut said = String::new();
                c.read_to_string(&mut said).unwrap();
                assert_eq!(said, "hello\n");
            }
            Err(_) => assert!(!network),
        }
    }
}

#[test]
fn it_starts_no_other_program() {
    let p = place();
    // bash gives up when it cannot start the program; if it could, it would stay in its endless loop.
    let run = start(&p, "/usr/bin/true", true, MINUTE, || true);
    assert_eq!(run.ends(), End::Closed);
}

/// A process of the user beside the trial, with a word in its arguments and one in its environment.
struct Neighbour(std::process::Child, String);

fn neighbour() -> Neighbour {
    let mark = random_name().unwrap();
    // No other program inside, so the shell itself stays and keeps both words.
    let child = Command::new("/bin/bash").args(["-c", "while read -r _; do :; done", &format!("arg-{mark}")]).env("NEIGHBOUR", format!("env-{mark}"))
        .stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
    Neighbour(child, mark)
}

impl Drop for Neighbour {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn it_sends_no_signal_to_another_process() {
    let p = place();
    let mut other = neighbour();
    let pid = other.0.id();
    // To itself it may: a program that ends itself, or one of its threads, does that with a signal.
    let run = start(&p, &format!("trap 'echo own-signal' USR1\nkill -USR1 $$\nif kill -0 {pid}; then echo seen; else echo no-look; fi\nif kill -KILL {pid}; then echo killed; else echo no-kill; fi"), true, MINUTE, || true);
    let text = p.wrote("done");
    run.stopped();
    assert!(text.contains("own-signal") && text.contains("no-look") && text.contains("no-kill"), "{text}");
    assert!(other.0.try_wait().unwrap().is_none(), "the other process lives");
}

/// What a program that ships with macOS finds out when it takes the place of the app. perl can ask the
/// kernel by number: 202 is sysctl, 336 is proc_info, 96 is setpriority.
fn asks(p: &Place, network: bool, perl: &str) -> String {
    let run = start(p, &format!("exec /usr/bin/perl -e '$| = 1; {perl} print \"\\nasked\\n\"; sleep 60;'"), network, MINUTE, || true);
    let text = p.wrote("asked");
    run.stopped();
    text
}

#[test]
fn it_learns_nothing_about_another_process() {
    let p = place();
    let other = neighbour();
    let pid = other.0.id();
    let look = |of: &str| format!(r#"my $of = {of}; for my $what (49, 38) {{ my $mib = pack("i3", 1, $what, $of); my $buf = "\0" x 1048576; my $len = pack("Q", length $buf);
        my $r = syscall(202, $mib, 3, $buf, $len, 0, 0); print "args-$what:", $r == 0 ? "yes " : "no ", $buf =~ /(\w+-[0-9a-f]{{32}})/g, "\n"; }}"#);
    let text = asks(&p, true, &look(&pid.to_string()));
    assert!(!text.contains(&other.1) && text.contains("args-49:no") && text.contains("args-38:no"), "{text}");
    // The same question about itself is answered, so the one above was a real one.
    assert!(asks(&p, true, &look("$$")).contains("args-49:yes"));
    // kern.proc.pid, the path and the folder of the process, and its priority.
    let more = |of: &str| format!(r#"my $of = {of}; my $mib = pack("i4", 1, 14, 1, $of); my $buf = "\0" x 4096; my $len = pack("Q", 4096);
        my $r = syscall(202, $mib, 4, $buf, $len, 0, 0); print "entry:", $r == 0 && unpack("Q", $len) > 0 ? "yes" : "no", "\n";
        print "path:", syscall(336, 2, $of, 11, 0, $buf, 4096) == 0 ? "yes" : "no", "\n";
        print "folder:", syscall(336, 2, $of, 9, 0, $buf, 4096) > 0 ? "yes" : "no", "\n";
        print "priority:", syscall(96, 0, $of, 20) == 0 ? "yes" : "no", "\n";"#);
    let text = asks(&p, true, &more(&pid.to_string()));
    for what in ["entry", "path", "folder", "priority"] { assert!(text.contains(&format!("{what}:no")), "{what}: {text}"); }
    let text = asks(&p, true, &more("$$"));
    for what in ["entry", "path", "folder"] { assert!(text.contains(&format!("{what}:yes")), "{what} of itself: {text}"); }
}

#[test]
fn a_program_of_macos_in_its_place_tells_it_nothing_about_another_process() {
    let other = neighbour();
    // Outside the trial pgrep finds the neighbour by its arguments, so the question is a real one.
    let found = Command::new("/usr/bin/pgrep").args(["-lf", &other.1]).output().unwrap();
    assert!(String::from_utf8_lossy(&found.stdout).contains(&other.0.id().to_string()));
    // The app ends at once and its folder with it, so the answer goes out through the open network.
    let p = place();
    let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    server.set_nonblocking(true).unwrap();
    // Half of the word is in the question, the whole of it only in an answer.
    let run = start(&p, &format!("exec 3<>/dev/tcp/127.0.0.1/{}; echo asking >&3; exec /usr/bin/pgrep -lf arg-{} >&3 2>&3", server.local_addr().unwrap().port(), &other.1[..16]), true, MINUTE, || true);
    assert_eq!(run.ends(), End::Closed);
    let (mut from, _) = server.accept().unwrap();
    from.set_nonblocking(false).unwrap();
    let mut said = String::new();
    from.read_to_string(&mut said).unwrap();
    assert!(said.starts_with("asking") && !said.contains(&other.1), "{said}");
}

#[test]
fn a_local_socket_of_another_program_stays_closed() {
    // Also with the network on: behind such a socket can be Docker or an ssh agent.
    for network in [false, true] {
        let p = place();
        let at = p.home.join("s");
        let server = std::os::unix::net::UnixListener::bind(&at).unwrap();
        server.set_nonblocking(true).unwrap();
        let text = asks(&p, network, &format!(r#"use Socket; socket(my $s, PF_UNIX, SOCK_STREAM, 0) or die; print connect($s, sockaddr_un("{}")) ? "reached" : "refused $!", "\n";
            chdir $ENV{{TMPDIR}}; socket(my $l, PF_UNIX, SOCK_STREAM, 0) or die; socket(my $c, PF_UNIX, SOCK_STREAM, 0) or die;
            print bind($l, sockaddr_un("own")) && listen($l, 1) && connect($c, sockaddr_un("own")) ? "own-yes" : "own-no $!", "\n";
            socket(my $n, PF_UNIX, SOCK_STREAM, 0) or die; print connect($n, sockaddr_un("/private/var/run/mDNSResponder")) ? "name-yes" : "name-no", "\n";"#, at.display()));
        assert!(text.contains("refused Operation not permitted") && !text.contains("reached"), "{text}");
        assert_eq!((text.contains("own-yes"), text.contains("name-yes")), (network, network), "{text}");
        assert!(server.accept().is_err(), "nobody came");
    }
}

#[test]
fn a_profile_this_macos_does_not_know_is_an_error_and_not_an_end() {
    assert_eq!(accepted("(version 1)(allow default)"), Ok(()));
    assert!(accepted("(version 1)(allow default)(deny no-such-operation)").is_err());
}

#[test]
fn it_ends_with_the_time_and_with_the_session() {
    let p = place();
    let run = start(&p, "", false, Duration::from_millis(700), || true);
    assert_eq!(run.ends(), End::TimeOver);
    let live = Arc::new(AtomicBool::new(true));
    let session = live.clone();
    let run = start(&p, "", false, MINUTE, move || session.load(SeqCst));
    p.wrote("done");
    live.store(false, SeqCst);
    assert_eq!(run.ends(), End::SessionOver);
    assert!(p.runs().is_empty());
}

/// Only for a trial this test started and that still runs.
fn signal(run: &Started, signal: i32) {
    // SAFETY: our own child, which nobody collected yet.
    assert_eq!(unsafe { libc::kill(run.pid, signal) }, 0);
}

#[test]
fn a_paused_app_has_not_closed_and_can_be_stopped() {
    let p = place();
    let run = start(&p, "", false, MINUTE, || true);
    p.wrote("done");
    signal(&run, libc::SIGSTOP);
    assert!(run.over.recv_timeout(Duration::from_secs(1)).is_err(), "paused is not closed");
    signal(&run, libc::SIGCONT);
    assert!(run.over.recv_timeout(Duration::from_millis(500)).is_err(), "it goes on");
    signal(&run, libc::SIGSTOP);
    let began = Instant::now();
    run.stopped();
    assert!(began.elapsed() < Duration::from_secs(5));
    assert!(p.runs().is_empty());
}

/// An app that uses a whole processor and ignores every signal a program can ignore. No child of it can
/// leave the group and stay behind: it may start none, and it cannot leave the group itself either.
#[test]
fn an_app_that_spins_and_ignores_every_polite_signal_is_gone_within_five_seconds() {
    let p = place();
    // 147 is setsid.
    let run = start(&p, r#"exec /usr/bin/perl -e '
        $| = 1;
        for (keys %SIG) { $SIG{$_} = "IGNORE" unless /KILL|STOP/ }
        for (qw(TERM INT HUP QUIT)) { kill $_, $$ }
        my $child = fork();
        if (defined $child && $child == 0) { syscall(147); while (1) {} }
        print defined $child ? "child\n" : "alone\n";
        print "left\n" if syscall(147) > 0;
        print "done\n";
        while (1) {}'"#, false, MINUTE, || true);
    let text = p.wrote("done");
    assert!(text.contains("alone") && !text.contains("child") && !text.contains("left"), "{text}");
    let began = Instant::now();
    run.stopped();
    assert!(began.elapsed() < Duration::from_secs(5));
}

/// The stop of a person goes through the main thread. While that hangs, nobody could press anything.
#[test]
fn it_ends_by_itself_when_the_main_thread_of_braavolabs_hangs() {
    let p = place();
    let app = check_app(&make_app(&p.home.join(FOLDER), "Demo", "com.acme.demo", ""), &p.home).unwrap();
    let (tx, over) = mpsc::channel();
    let how = Launch { pulse: Pulse::new(|| (), Arc::default()), ..p.how(false, MINUTE) };
    let began = Instant::now();
    launch(&app, how, Arc::default(), || true, |_| (), move |end| { let _ = tx.send(end); }).unwrap();
    assert_eq!(over.recv_timeout(Duration::from_secs(10)), Ok(End::Frozen));
    assert!(began.elapsed() >= Duration::from_secs(2) && p.runs().is_empty());
}

/// Every text field asks the password helper for suggestions. The app is told not to ask, and the helper stays denied.
#[test]
fn it_is_told_not_to_ask_for_passwords_and_could_not_get_them() {
    let p = place();
    let run = start(&p, "echo \"told=$*\"", true, MINUTE, || true);
    let text = p.wrote("done");
    run.stopped();
    assert!(text.contains("told=-NSAutoFillHeuristicsEnabled NO\n"), "{text}");
    for network in [false, true] {
        let rules = profile(Path::new("/Users/dev/Developer/Demo.app"), Path::new("/Users/dev"), &[PathBuf::from("/private/x")], network);
        assert!(rules.contains("(deny mach-lookup (xpc-service-name-regex #\"\"))") && !rules.contains("(allow mach-lookup"), "{rules}");
    }
}

#[test]
fn an_app_that_changed_after_the_question_is_not_started() {
    let p = place();
    let bundle = make_app(&p.home.join(FOLDER), "Demo", "com.acme.demo", "");
    let app = check_app(&bundle, &p.home).unwrap();
    make_app(&p.home.join(FOLDER), "Demo", "com.acme.other", "");
    let begun = Arc::new(AtomicBool::new(false));
    let (a, b) = (begun.clone(), begun.clone());
    assert!(launch(&app, p.how(false, MINUTE), Arc::default(), || true, move |_| a.store(true, SeqCst), move |_| b.store(true, SeqCst)).is_err());
    assert!(!begun.load(SeqCst) && p.runs().is_empty());
}

#[test]
fn an_app_that_was_stopped_during_the_checks_is_not_started() {
    let p = place();
    let app = check_app(&make_app(&p.home.join(FOLDER), "Demo", "com.acme.demo", ""), &p.home).unwrap();
    let began = Arc::new(AtomicBool::new(false));
    for (stopped, wanted) in [(true, true), (false, false)] {
        let seen = began.clone();
        assert_eq!(launch(&app, p.how(false, MINUTE), Arc::new(AtomicBool::new(stopped)), move || wanted, move |_| seen.store(true, SeqCst), |_| ()), Err("stopped before the start".into()));
    }
    assert!(!began.load(SeqCst) && p.runs().is_empty());
}

#[test]
fn folders_of_a_killed_braavolabs_are_removed_and_no_other() {
    let p = place();
    let ours = p.base.join(format!("{PREFIX}{}", random_name().unwrap()));
    let others = [p.base.join("braavo-trial-notes"), p.base.join("something")];
    for d in others.iter().chain([&ours]) { std::fs::create_dir(d).unwrap(); }
    sweep_in(&p.base);
    assert!(!ours.exists() && others.iter().all(|d| d.exists()));
}
