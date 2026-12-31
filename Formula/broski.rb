class Broski < Formula
  desc "Keep personal responsibilities across OpenCode sessions"
  homepage "https://github.com/altaywtf/broski"
  url "https://github.com/altaywtf/broski/releases/download/v0.1.0/broski-0.1.0-macos-arm64.tar.gz"
  sha256 "046c180a563a06dca647e9ec0933ef6eab224931730cd84f324410b4f117538b"
  license "MIT"

  on_macos do
    depends_on arch: :arm64
  end

  on_linux do
    on_arm do
      url "https://github.com/altaywtf/broski/releases/download/v0.1.0/broski-0.1.0-linux-arm64.tar.gz"
      sha256 "7da38d1cd2181b93cc486a25488a5d1f2dc192309306865944ca5d347b486353"
    end
    on_intel do
      url "https://github.com/altaywtf/broski/releases/download/v0.1.0/broski-0.1.0-linux-x64.tar.gz"
      sha256 "2b58e7e369615ab4c64fd58be1e369bf3054d5306274ed2deccf184b58fecaac"
    end
  end

  def install
    bin.install "bin/broski"
    share.install "share/broski"
  end

  test do
    assert_equal "broski #{version}", shell_output("#{bin}/broski --version").strip
    assert_path_exists share/"broski/server.js"
  end
end
