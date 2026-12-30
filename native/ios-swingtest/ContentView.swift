// SwingTest：アプリにしたときの撮影を確かめるための試作（iPhone）
//
// スマホ本体のカメラの仕組み（AVFoundation）で録画し、撮り終わったら
// 「映像が途中で止まっていないか」「1秒に何コマ撮れたか」を自動で調べて表示します。
// Web版（ブラウザ）の SwingFrame では、iPhone 16 の 1080p・60コマで、
// スイングの途中で映像だけが止まることがありました。それがアプリなら起きないかを見るためのものです。
//
// 使い方は同じフォルダの README.md を見てください。

import SwiftUI
import AVFoundation
import AVKit
import Photos

// MARK: - 撮り方

nonisolated enum Mode: String, CaseIterable, Identifiable, Sendable {
    case hd60, uhd60, slow120, slow240

    var id: String { rawValue }

    var label: String {
        switch self {
        case .hd60: return "1080p 60"
        case .uhd60: return "4K 60"
        case .slow120: return "スロー120"
        case .slow240: return "スロー240"
        }
    }

    var width: Int32 { self == .uhd60 ? 3840 : 1920 }
    var height: Int32 { self == .uhd60 ? 2160 : 1080 }

    var fps: Double {
        switch self {
        case .hd60, .uhd60: return 60
        case .slow120: return 120
        case .slow240: return 240
        }
    }
}

// MARK: - カメラ（録画の処理は画面とは別の流れで動かす）

nonisolated final class CaptureCore: NSObject, AVCaptureFileOutputRecordingDelegate, @unchecked Sendable {
    let session = AVCaptureSession()
    private let output = AVCaptureMovieFileOutput()
    private var device: AVCaptureDevice?
    private let queue = DispatchQueue(label: "swingtest.capture")

    var onStatus: (@Sendable (String) -> Void)?
    var onStart: (@Sendable () -> Void)?
    var onFinish: (@Sendable (URL) -> Void)?

    func setup(mode: Mode) {
        queue.async {
            self.session.beginConfiguration()
            if self.session.inputs.isEmpty {
                guard let cam = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back),
                      let input = try? AVCaptureDeviceInput(device: cam),
                      self.session.canAddInput(input) else {
                    self.session.commitConfiguration()
                    self.onStatus?("カメラを使えませんでした")
                    return
                }
                self.session.addInput(input)
                self.device = cam
                if let mic = AVCaptureDevice.default(for: .audio),
                   let micInput = try? AVCaptureDeviceInput(device: mic),
                   self.session.canAddInput(micInput) {
                    self.session.addInput(micInput)
                }
                if self.session.canAddOutput(self.output) {
                    self.session.addOutput(self.output)
                }
            }
            self.session.commitConfiguration()
            self.applyOnQueue(mode)
            if !self.session.isRunning {
                self.session.startRunning()
            }
        }
    }

    func apply(mode: Mode) {
        queue.async { self.applyOnQueue(mode) }
    }

    private func applyOnQueue(_ mode: Mode) {
        guard let d = device else { return }
        let candidates = d.formats.filter { f in
            let dim = CMVideoFormatDescriptionGetDimensions(f.formatDescription)
            return dim.width == mode.width && dim.height == mode.height &&
                f.videoSupportedFrameRateRanges.contains { $0.maxFrameRate >= mode.fps }
        }
        let preferred = candidates.first {
            CMFormatDescriptionGetMediaSubType($0.formatDescription) == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        } ?? candidates.first
        guard let format = preferred else {
            onStatus?("この機種では「\(mode.label)」は選べません")
            return
        }
        session.beginConfiguration()
        do {
            try d.lockForConfiguration()
            d.activeFormat = format
            let t = CMTime(value: 1, timescale: CMTimeScale(mode.fps))
            d.activeVideoMinFrameDuration = t
            d.activeVideoMaxFrameDuration = t
            d.unlockForConfiguration()
            onStatus?("\(mode.label)：\(mode.width)×\(mode.height)・1秒に\(Int(mode.fps))コマで撮ります")
        } catch {
            onStatus?("設定を変えられませんでした")
        }
        session.commitConfiguration()
    }

    func toggle() {
        queue.async {
            if self.output.isRecording {
                self.output.stopRecording()
                return
            }
            let name = "swing_\(Int(Date().timeIntervalSince1970)).mov"
            let url = FileManager.default.temporaryDirectory.appendingPathComponent(name)
            if let c = self.output.connection(with: .video), c.isVideoRotationAngleSupported(90) {
                c.videoRotationAngle = 90 // 縦向きで保存する
            }
            self.output.startRecording(to: url, recordingDelegate: self)
        }
    }

    func fileOutput(_ output: AVCaptureFileOutput, didStartRecordingTo fileURL: URL, from connections: [AVCaptureConnection]) {
        onStart?()
    }

    func fileOutput(_ output: AVCaptureFileOutput, didFinishRecordingTo outputFileURL: URL, from connections: [AVCaptureConnection], error: Error?) {
        // 正常に終わっても error が入ることがあるので、ファイルがあれば調べる
        if FileManager.default.fileExists(atPath: outputFileURL.path) {
            onFinish?(outputFileURL)
        } else {
            onStatus?("保存できませんでした")
            onFinish?(outputFileURL)
        }
    }
}

// MARK: - 撮った動画を調べる

nonisolated enum Analyzer {
    static func run(url: URL, expectedFps: Double) async -> String {
        let asset = AVURLAsset(url: url)
        do {
            let videoTracks = try await asset.loadTracks(withMediaType: .video)
            let audioTracks = try await asset.loadTracks(withMediaType: .audio)
            guard let vt = videoTracks.first else { return "映像が入っていません" }
            let vRange = try await vt.load(.timeRange)
            let vEnd = CMTimeGetSeconds(CMTimeRangeGetEnd(vRange))
            var aEnd = 0.0
            if let at = audioTracks.first {
                let aRange = try await at.load(.timeRange)
                aEnd = CMTimeGetSeconds(CMTimeRangeGetEnd(aRange))
            }
            let size = try await vt.load(.naturalSize)

            // 1コマずつの時刻を読む
            let reader = try AVAssetReader(asset: asset)
            let out = AVAssetReaderTrackOutput(track: vt, outputSettings: nil)
            out.alwaysCopiesSampleData = false
            reader.add(out)
            reader.startReading()
            var times: [Double] = []
            while let sb = out.copyNextSampleBuffer() {
                if CMSampleBufferGetNumSamples(sb) > 0 {
                    times.append(CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sb)))
                }
            }
            times.sort()
            guard times.count > 1, let first = times.first, let last = times.last, last > first else {
                return "コマを読み取れませんでした"
            }
            var gaps = 0
            var worst = 0.0
            for i in 1..<times.count {
                let g = times[i] - times[i - 1]
                if g > 2.5 / expectedFps { gaps += 1 }
                worst = max(worst, g)
            }
            let rate = Double(times.count - 1) / (last - first)

            var verdict = "✅ 映像は最後まで止まらずに撮れています"
            if aEnd - vEnd > 0.5 {
                verdict = "⚠️ 映像が \(String(format: "%.1f", vEnd)) 秒目で止まっています（音は続いている）"
            } else if gaps > 0 || rate < expectedFps * 0.9 {
                verdict = "⚠️ ところどころコマが抜けています"
            }

            return """
            \(verdict)
            大きさ：\(Int(size.width))×\(Int(size.height))
            長さ：映像 \(String(format: "%.1f", vEnd))秒／音 \(String(format: "%.1f", aEnd))秒
            コマ：\(times.count)コマ（1秒に平均 \(String(format: "%.1f", rate))コマ／設定 \(Int(expectedFps))）
            途切れ：\(gaps)回（いちばん長い間 \(String(format: "%.3f", worst))秒）
            """
        } catch {
            return "調べられませんでした：\(error.localizedDescription)"
        }
    }
}

// MARK: - 画面の状態

@MainActor
final class CameraModel: ObservableObject {
    let core = CaptureCore()
    @Published var mode: Mode = .hd60
    @Published var status = "準備しています…"
    @Published var recording = false
    @Published var startedAt = Date()
    @Published var lastURL: URL?
    @Published var report = ""
    private var started = false
    private var recordingMode: Mode = .hd60

    func start() {
        guard !started else { return }
        started = true
        core.onStatus = { [weak self] text in
            Task { @MainActor in self?.status = text }
        }
        core.onStart = { [weak self] in
            Task { @MainActor in
                self?.recording = true
                self?.startedAt = Date()
            }
        }
        core.onFinish = { [weak self] url in
            Task { @MainActor in self?.finished(url) }
        }
        Task {
            let camOK = await AVCaptureDevice.requestAccess(for: .video)
            _ = await AVCaptureDevice.requestAccess(for: .audio)
            if camOK {
                core.setup(mode: mode)
            } else {
                status = "カメラの許可がありません（設定アプリ → SwingTest で許可してください）"
            }
        }
    }

    func setMode(_ m: Mode) {
        mode = m
        core.apply(mode: m)
    }

    func toggle() {
        if !recording {
            recordingMode = mode
            report = ""
        }
        core.toggle()
    }

    private func finished(_ url: URL) {
        recording = false
        lastURL = url
        report = "調べています…"
        let fps = recordingMode.fps
        Task.detached {
            let r = await Analyzer.run(url: url, expectedFps: fps)
            await MainActor.run { self.report = r }
        }
    }

    func saveToPhotos() {
        guard let url = lastURL else { return }
        Task {
            let st = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
            guard st == .authorized || st == .limited else {
                status = "写真への保存が許可されていません（設定アプリ → SwingTest）"
                return
            }
            do {
                try await PHPhotoLibrary.shared().performChanges {
                    PHAssetCreationRequest.forAsset().addResource(with: .video, fileURL: url, options: nil)
                }
                status = "写真アプリに保存しました"
            } catch {
                status = "保存できませんでした"
            }
        }
    }
}

// MARK: - カメラの映像を映す

struct CameraPreview: UIViewRepresentable {
    let session: AVCaptureSession

    final class PreviewView: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var previewLayer: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
    }

    func makeUIView(context: Context) -> PreviewView {
        let v = PreviewView()
        v.previewLayer.session = session
        v.previewLayer.videoGravity = .resizeAspect
        return v
    }

    func updateUIView(_ uiView: PreviewView, context: Context) {}
}

// MARK: - 画面

struct ContentView: View {
    @StateObject private var cam = CameraModel()
    @State private var showPlayer = false

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            CameraPreview(session: cam.core.session).ignoresSafeArea()

            VStack(spacing: 8) {
                Picker("撮り方", selection: Binding(get: { cam.mode }, set: { cam.setMode($0) })) {
                    ForEach(Mode.allCases) { m in
                        Text(m.label).tag(m)
                    }
                }
                .pickerStyle(.segmented)
                .disabled(cam.recording)
                .padding(.horizontal)
                .padding(.top, 8)

                Text(cam.status)
                    .font(.footnote)
                    .foregroundStyle(.white)
                    .padding(6)
                    .background(.black.opacity(0.5), in: RoundedRectangle(cornerRadius: 6))

                if cam.recording {
                    TimelineView(.periodic(from: .now, by: 0.2)) { ctx in
                        Text("● 録画中 \(String(format: "%.1f", ctx.date.timeIntervalSince(cam.startedAt)))秒")
                            .font(.headline)
                            .foregroundStyle(.red)
                    }
                }

                Spacer()

                if !cam.report.isEmpty {
                    Text(cam.report)
                        .font(.system(size: 13))
                        .foregroundStyle(.white)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(10)
                        .background(.black.opacity(0.7), in: RoundedRectangle(cornerRadius: 8))
                        .padding(.horizontal)
                }

                HStack(spacing: 28) {
                    Button("見る") { showPlayer = true }
                        .disabled(cam.lastURL == nil || cam.recording)
                        .frame(width: 80)

                    Button(action: { cam.toggle() }) {
                        ZStack {
                            Circle().stroke(.white, lineWidth: 4).frame(width: 74, height: 74)
                            if cam.recording {
                                RoundedRectangle(cornerRadius: 6).fill(.red).frame(width: 30, height: 30)
                            } else {
                                Circle().fill(.red).frame(width: 60, height: 60)
                            }
                        }
                    }

                    Button("写真に保存") { cam.saveToPhotos() }
                        .disabled(cam.lastURL == nil || cam.recording)
                        .frame(width: 80)
                }
                .foregroundStyle(.white)
                .padding(.bottom, 16)
            }
        }
        .onAppear {
            UIApplication.shared.isIdleTimerDisabled = true
            cam.start()
        }
        .sheet(isPresented: $showPlayer) {
            if let url = cam.lastURL {
                PlayerSheet(url: url)
            }
        }
    }
}

struct PlayerSheet: View {
    @State private var player: AVPlayer

    init(url: URL) {
        _player = State(initialValue: AVPlayer(url: url))
    }

    var body: some View {
        VStack {
            VideoPlayer(player: player)
            HStack(spacing: 20) {
                Button("ふつう") { player.rate = 1 }
                Button("1/2") { player.rate = 0.5 }
                Button("1/4") { player.rate = 0.25 }
                Button("1/8") { player.rate = 0.125 }
            }
            .padding()
        }
        .onAppear { player.play() }
    }
}
