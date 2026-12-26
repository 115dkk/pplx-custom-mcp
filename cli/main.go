package main

import (
	"os"

	"github.com/115dkk/pplx-custom-mcp/cli/internal/app"
)

var version = "dev"

func main() {
	os.Exit(app.Run(os.Args[1:], version, os.Getenv("PERPLEXITY_API_KEY"), os.Stdout, os.Stderr, nil))
}
